import {
  getAddress,
  hashMessage,
  isAddress,
  isErc6492Signature,
  isHex,
  parseErc6492Signature,
  recoverMessageAddress,
  type Hex,
} from "viem";
import { createSiweMessage } from "viem/siwe";
import type { Chain } from "../chain/client.js";
import { erc1271Valid, erc6492Valid, hasCodeAtFloor } from "../chain/owner-sig.js";
import type { Address } from "../config.js";
import { requireChain } from "./chain-failure.js";
import { ApiError } from "./errors.js";

/**
 * The per-request wallet sign-in: the x402 `SIGN-IN-WITH-X` header (CAIP-122,
 * EIP-4361 text for `eip155`).
 *
 * The header is `base64(JSON)` of the fields below. The signed text is the
 * EIP-4361 message rebuilt here from those fields, so a header carries no text
 * of its own and cannot sign one thing while claiming another. Stateless: no
 * nonce store, and a header is reusable until it expires — which is why its
 * lifetime is capped.
 */

/** The header, lower-cased as Node delivers it. */
export const SIWX_HEADER = "sign-in-with-x";

/** The longest lifetime this node accepts, `expirationTime − issuedAt`, seconds. */
export const SIWX_MAX_LIFETIME_SECONDS = 3600;

/** How far in the future `issuedAt` may sit, for a client clock running ahead, seconds. */
export const SIWX_SKEW_SECONDS = 60;

/** What a header decodes to. `statement` is the only optional field. */
export interface SignIn {
  domain: string;
  address: string;
  uri: string;
  version: "1";
  chainId: string;
  type: "eip191";
  nonce: string;
  issuedAt: string;
  expirationTime: string;
  statement?: string;
  signature: string;
}

const REQUIRED = [
  "domain",
  "address",
  "uri",
  "version",
  "chainId",
  "type",
  "nonce",
  "issuedAt",
  "expirationTime",
  "signature",
] as const;
const FIELDS = new Set<string>([...REQUIRED, "statement"]);

/** What the gate checks a header against. */
export interface SignInContext {
  /** `SIWX_DOMAINS`. */
  domains: readonly string[];
  /** The deployment chain. */
  chainId: number;
  /** For a signature that does not recover locally: ERC-1271 / ERC-6492. */
  chain: Chain | undefined;
  /** Unix milliseconds. */
  now: number;
}

/**
 * `401 invalid_sign_in`. `param` names the header field at fault — the whole
 * header when it is absent or undecodable — and the message says why.
 */
const refuse = (param: string, message: string): ApiError =>
  new ApiError(401, "authentication", message, param, "invalid_sign_in");

/**
 * `signature` with any ERC-6492 wrapper removed: what a deployed wallet checks.
 * A signature that ends in the wrapper's magic and is not one is `invalid_sign_in`.
 */
export function innerSignature(signature: Hex): Hex {
  if (!isErc6492Signature(signature)) return signature;
  try {
    return parseErc6492Signature(signature).signature;
  } catch {
    throw refuse("signature", "signature ends in the ERC-6492 magic and is not an ERC-6492 wrapper.");
  }
}

/** The EIP-4361 text the header's fields describe. */
export function signInMessage(fields: SignIn): string {
  return createSiweMessage({
    domain: fields.domain,
    address: getAddress(fields.address),
    statement: fields.statement,
    uri: fields.uri,
    version: fields.version,
    chainId: chainIdOf(fields.chainId),
    nonce: fields.nonce,
    issuedAt: new Date(fields.issuedAt),
    expirationTime: new Date(fields.expirationTime),
  });
}

/** `eip155:<id>` → the id, or `NaN`. */
function chainIdOf(caip2: string): number {
  const match = /^eip155:([1-9][0-9]*)$/.exec(caip2);
  return match === null ? Number.NaN : Number(match[1]);
}

/** The header, decoded and shape-checked; any defect is `invalid_sign_in`. */
export function decodeSignIn(header: string | string[] | undefined): SignIn {
  if (header === undefined || header === "") {
    throw refuse(SIWX_HEADER, `Missing ${SIWX_HEADER.toUpperCase()} header.`);
  }
  if (Array.isArray(header) || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) {
    throw refuse(SIWX_HEADER, `${SIWX_HEADER.toUpperCase()} must be one base64(JSON) value.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw refuse(SIWX_HEADER, `${SIWX_HEADER.toUpperCase()} is not base64(JSON).`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw refuse(SIWX_HEADER, `${SIWX_HEADER.toUpperCase()} must decode to a JSON object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!FIELDS.has(key)) throw refuse(key, `Unknown sign-in field: ${key}.`);
  }
  for (const key of REQUIRED) {
    if (typeof record[key] !== "string") throw refuse(key, `Sign-in field ${key} must be a string.`);
  }
  if (record.statement !== undefined && typeof record.statement !== "string") {
    throw refuse("statement", "Sign-in field statement must be a string.");
  }
  const fields = record as unknown as SignIn;
  if (fields.version !== "1") throw refuse("version", 'version must be "1".');
  if (fields.type !== "eip191") throw refuse("type", 'type must be "eip191".');
  if (!isAddress(fields.address, { strict: false })) throw refuse("address", "address is not an address.");
  if (!isHex(fields.signature, { strict: true }) || fields.signature.length % 2 !== 0) {
    throw refuse("signature", "signature must be 0x-prefixed hex.");
  }
  for (const key of ["issuedAt", "expirationTime"] as const) {
    const at = new Date(fields[key]);
    // The text is rebuilt with `toISOString`, so only that spelling signs the
    // text the client signed.
    if (Number.isNaN(at.getTime()) || at.toISOString() !== fields[key]) {
      throw refuse(key, `${key} must be an ISO 8601 UTC time as YYYY-MM-DDTHH:mm:ss.sssZ.`);
    }
  }
  return fields;
}

/**
 * The address a header signs in, or `invalid_sign_in`. The rules, in order:
 *
 *   1. `domain` is one of `SIWX_DOMAINS` and `uri`'s host is `domain`;
 *   2. `chainId` is the deployment chain;
 *   3. `issuedAt ≤ now + skew`, `expirationTime > now`, lifetime ≤ 1 h;
 *   4. the signature: an address that recovers locally needs no RPC. Otherwise,
 *      at the node's floor: an address with code answers ERC-1271 over the
 *      EIP-191 hash, with the gas `SigCheck` gives it; an address without code
 *      is a wallet not yet deployed, and only an ERC-6492 signature is asked of
 *      the chain, through the deployless validator with its own gas. A revert or
 *      an EVM halt is a `401`; a read that fails is a retryable `503`, never a
 *      `401`.
 */
export async function verifySignIn(
  header: string | string[] | undefined,
  context: SignInContext,
): Promise<Address> {
  const fields = decodeSignIn(header);

  if (!context.domains.includes(fields.domain)) {
    throw refuse("domain", `domain ${fields.domain} is not a domain this node signs in.`);
  }
  let uriHost: string;
  try {
    uriHost = new URL(fields.uri).host;
  } catch {
    throw refuse("uri", "uri is not a URI.");
  }
  if (uriHost !== fields.domain) throw refuse("uri", "uri's host is not domain.");

  if (chainIdOf(fields.chainId) !== context.chainId) {
    throw refuse("chainId", `chainId must be eip155:${context.chainId}.`);
  }

  const issuedAt = Date.parse(fields.issuedAt);
  const expiresAt = Date.parse(fields.expirationTime);
  if (issuedAt > context.now + SIWX_SKEW_SECONDS * 1000) {
    throw refuse("issuedAt", "issuedAt is in the future.");
  }
  if (expiresAt <= context.now) throw refuse("expirationTime", "The sign-in has expired.");
  if (expiresAt - issuedAt > SIWX_MAX_LIFETIME_SECONDS * 1000) {
    throw refuse(
      "expirationTime",
      `expirationTime − issuedAt exceeds ${SIWX_MAX_LIFETIME_SECONDS} seconds.`,
    );
  }

  let message: string;
  try {
    message = signInMessage(fields);
  } catch {
    // viem's EIP-4361 field rules: a domain it cannot name, a nonce shorter than
    // 8 alphanumerics, a statement with a newline.
    throw refuse(SIWX_HEADER, "The fields do not form an EIP-4361 message.");
  }
  const address = getAddress(fields.address) as Address;
  const signature = fields.signature as Hex;

  const recovered = await recoverMessageAddress({ message, signature }).catch(() => null);
  if (recovered === address) return address;

  const chain = requireChain(context.chain);
  const hash = hashMessage(message);
  let valid: boolean;
  if (await hasCodeAtFloor(chain, address)) {
    // A deployed wallet is asked about its own signature, unwrapped, as
    // ERC-6492 has it. No contract calls it on chain, so there is no caller to
    // stand in for.
    valid = await erc1271Valid(chain, address, hash, innerSignature(signature), undefined);
  } else if (isErc6492Signature(signature)) {
    valid = await erc6492Valid(chain, address, hash, signature);
  } else {
    valid = false;
  }
  if (!valid) throw refuse("signature", "The signature does not sign this message for address.");
  return address;
}
