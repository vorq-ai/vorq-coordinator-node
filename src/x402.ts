import { randomBytes } from "node:crypto";
import { importJWK, importPKCS8, SignJWT } from "jose";
import { getAddress, isAddress } from "viem";
import type { Address, Addresses, X402Config } from "./config.js";

/**
 * The x402 v2 `exact` payment a top-up is made with: what the `402` offers, how
 * the client's payment is read back and checked against it, and the
 * facilitator that verifies and settles it.
 *
 * Wire shapes are the x402 v2 specification's: `PAYMENT-REQUIRED` carries the
 * base64 `PaymentRequired`, `PAYMENT-SIGNATURE` the base64 `PaymentPayload`,
 * `PAYMENT-RESPONSE` the base64 `SettlementResponse`. An `exact` payment on an
 * EVM chain is an EIP-3009 `transferWithAuthorization` of the token to `payTo`,
 * which the facilitator lands.
 */

export const PAYMENT_REQUIRED_HEADER = "payment-required";
export const PAYMENT_SIGNATURE_HEADER = "payment-signature";
export const PAYMENT_RESPONSE_HEADER = "payment-response";

/**
 * How long a signed payment stays valid, seconds. The reference server's
 * default, and the longest an `exact` payment from a wallet that caps its
 * validity window at 300 s can satisfy.
 */
export const MAX_TIMEOUT_SECONDS = 300;

/**
 * How long before `validBefore` the reference `exact` EVM verify already
 * refuses an authorization (`validBefore < now + 6`): too close to its deadline
 * to land.
 */
export const VALID_BEFORE_MARGIN_SECONDS = 6;

/** The CAIP-2 network id of an EVM chain. */
export const networkOf = (chainId: number): string => `eip155:${chainId}`;

/** The one offer a `402` makes: `PaymentRequirements`. */
export interface Requirements {
  scheme: "exact";
  network: string;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

/**
 * The offer for `amount` atomic units to `payTo`, in the payment token. `extra`
 * is the token's EIP-712 domain from the address book — the one `assertDomains`
 * proves against the deployed token at boot and every deposit signs under.
 */
export function requirementsOf(addresses: Addresses, payTo: Address, amount: bigint): Requirements {
  return {
    scheme: "exact",
    network: networkOf(addresses.chainId),
    amount: amount.toString(),
    asset: getAddress(addresses.usdc),
    payTo: getAddress(payTo),
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { name: addresses.tokenDomain.name, version: addresses.tokenDomain.version },
  };
}

/**
 * The Bazaar discovery extension: `{info, schema, routeTemplate}`. `info`
 * validates against `schema` (a facilitator refuses to catalog it otherwise),
 * and `routeTemplate` maps every owner's URL onto one catalog entry.
 */
export function bazaarExtension(owner: Address, amountUsd: string, example: object) {
  return {
    info: {
      input: {
        type: "http",
        method: "POST",
        bodyType: "json",
        body: {},
        queryParams: { amount: amountUsd },
        pathParams: { owner },
      },
      output: { type: "json", example },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST"] },
            bodyType: { type: "string", enum: ["json"] },
            body: { type: "object" },
            queryParams: {
              type: "object",
              properties: { amount: { type: "string" } },
              required: ["amount"],
              additionalProperties: false,
            },
            pathParams: {
              type: "object",
              properties: { owner: { type: "string" } },
              required: ["owner"],
              additionalProperties: false,
            },
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { type: { type: "string" }, example: { type: "object" } },
          required: ["type"],
        },
      },
      required: ["input"],
    },
    routeTemplate: "/v1/deposits/x402/:owner",
  };
}

export const encodeHeader = (value: object): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** An EIP-3009 authorization as an `exact` payload carries it: every value a string. */
export interface Authorization {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
}

/** A `PaymentPayload` as far as this node reads it; the whole object is what the facilitator gets. */
export interface Payment {
  raw: Record<string, unknown>;
  accepted: Record<string, unknown>;
  authorization: Authorization;
  /** The payer's signature over the authorization. */
  signature: `0x${string}`;
}

/** Why a payment header was refused, and the field at fault. */
export class PaymentRefusal extends Error {
  constructor(
    readonly code: "payment_malformed" | "payment_mismatch",
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `PAYMENT-SIGNATURE`, decoded and shape-checked. */
export function decodePayment(header: string | string[] | undefined): Payment {
  const malformed = (field: string, why: string) =>
    new PaymentRefusal("payment_malformed", field, `${field} ${why}`);
  if (typeof header !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) {
    throw malformed("PAYMENT-SIGNATURE", "must be one base64(JSON) value");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw malformed("PAYMENT-SIGNATURE", "is not base64(JSON)");
  }
  if (!object(raw)) throw malformed("PAYMENT-SIGNATURE", "must decode to a JSON object");
  if (raw.x402Version !== 2) throw malformed("x402Version", "must be 2");
  if (!object(raw.accepted)) throw malformed("accepted", "must be an object");
  const payload = raw.payload;
  if (!object(payload) || !object(payload.authorization) || typeof payload.signature !== "string") {
    throw malformed("payload", "must carry an EIP-3009 authorization and its signature");
  }
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(payload.signature)) {
    throw malformed("payload.signature", "must be 0x-prefixed hex");
  }
  const a = payload.authorization;
  for (const key of ["from", "to", "value", "validAfter", "validBefore", "nonce"] as const) {
    if (typeof a[key] !== "string") throw malformed(`payload.authorization.${key}`, "must be a string");
  }
  for (const key of ["from", "to"] as const) {
    if (!isAddress(a[key] as string, { strict: false })) {
      throw malformed(`payload.authorization.${key}`, "must be an address");
    }
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce as string)) {
    throw malformed("payload.authorization.nonce", "must be 32 bytes of 0x-prefixed hex");
  }
  return {
    raw,
    accepted: raw.accepted,
    authorization: {
      from: getAddress(a.from as string),
      to: getAddress(a.to as string),
      value: a.value as string,
      validAfter: a.validAfter as string,
      validBefore: a.validBefore as string,
      nonce: (a.nonce as string).toLowerCase() as `0x${string}`,
    },
    signature: payload.signature as `0x${string}`,
  };
}

/**
 * Refuses a payment that is not for exactly this offer: every member of
 * `accepted` equal to the requirements (addresses compared as addresses), and
 * the authorization itself to `payTo` for `amount`. What the facilitator lands
 * is the authorization, so the authorization is checked, not only its echo.
 */
export function assertPaymentFor(payment: Payment, requirements: Requirements): void {
  const mismatch = (field: string) =>
    new PaymentRefusal(
      "payment_mismatch",
      field,
      `${field} does not match this offer; pay the requirements this door's 402 names`,
    );
  const accepted = payment.accepted;
  for (const key of ["scheme", "network", "amount", "maxTimeoutSeconds"] as const) {
    if (accepted[key] !== requirements[key]) throw mismatch(`accepted.${key}`);
  }
  for (const key of ["asset", "payTo"] as const) {
    const value = accepted[key];
    if (typeof value !== "string" || !isAddress(value, { strict: false }) || getAddress(value) !== requirements[key]) {
      throw mismatch(`accepted.${key}`);
    }
  }
  const extra = accepted.extra;
  if (!object(extra) || extra.name !== requirements.extra.name || extra.version !== requirements.extra.version) {
    throw mismatch("accepted.extra");
  }
  if (payment.authorization.to !== requirements.payTo) throw mismatch("payload.authorization.to");
  if (payment.authorization.value !== requirements.amount) throw mismatch("payload.authorization.value");
}

// ---------------------------------------------------------------------------
// The facilitator
// ---------------------------------------------------------------------------

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  payer?: string;
}

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  payer?: string;
  transaction: string;
  network: string;
}

/**
 * The facilitator could not give a verdict: unreachable, timed out, or it
 * answered without one (a refused credential, a server error). For `settle`
 * the payment may or may not have moved.
 */
export class FacilitatorUnavailable extends Error {
  constructor(
    readonly operation: "verify" | "settle",
    message: string,
  ) {
    super(message);
  }
}

export interface Facilitator {
  verify(payment: Payment, requirements: Requirements): Promise<VerifyResponse>;
  settle(payment: Payment, requirements: Requirements): Promise<SettleResponse>;
}

/** The reference client's bound on one facilitator call. */
export const FACILITATOR_TIMEOUT_MS = 90_000;

/**
 * The facilitator at `X402_FACILITATOR_URL`, over HTTP: `POST {base}/verify`
 * and `POST {base}/settle`, each with `{x402Version, paymentPayload,
 * paymentRequirements}`, as the reference `HTTPFacilitatorClient` sends them.
 * A non-2xx answer that carries the verdict (`isValid` / `success`) is that
 * verdict; any other failure is {@link FacilitatorUnavailable}.
 *
 * With CDP credentials, every request carries `Authorization: Bearer <JWT>`
 * bound to its method, host and path ({@link cdpJwt}).
 */
export function httpFacilitator(config: X402Config, timeoutMs = FACILITATOR_TIMEOUT_MS): Facilitator {
  const base = new URL(config.facilitatorUrl);
  const call = async <T>(operation: "verify" | "settle", verdict: string, body: object): Promise<T> => {
    const path = `${base.pathname.replace(/\/$/, "")}/${operation}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.cdpApiKey !== null) {
      headers.authorization = `Bearer ${await cdpJwt(config.cdpApiKey, "POST", base.host, path)}`;
    }
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base.origin}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new FacilitatorUnavailable(operation, `the facilitator's ${operation} did not answer: ${String(error)}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (object(data) && typeof data[verdict] === "boolean") return data as T;
    throw new FacilitatorUnavailable(
      operation,
      `the facilitator's ${operation} answered ${response.status} without a verdict`,
    );
  };
  const body = (payment: Payment, requirements: Requirements) => ({
    x402Version: 2,
    paymentPayload: payment.raw,
    paymentRequirements: requirements,
  });
  return {
    verify: (payment, requirements) => call<VerifyResponse>("verify", "isValid", body(payment, requirements)),
    settle: (payment, requirements) => call<SettleResponse>("settle", "success", body(payment, requirements)),
  };
}

/**
 * A CDP API request JWT, restated from `@coinbase/cdp-sdk` 1.62.0
 * `auth/utils/jwt.js` (`generateJwt`): claims `{sub: keyId, iss: "cdp",
 * uris: ["<METHOD> <host><path>"]}`, `iat` = `nbf` = now, `exp` = now + 120;
 * header `{alg, kid: keyId, typ: "JWT", nonce: 16 random bytes as hex}`. An
 * Ed25519 secret is base64 of 64 bytes (seed then public key), signed EdDSA;
 * a PEM EC key is signed ES256.
 */
export async function cdpJwt(
  key: { id: string; secret: string },
  method: string,
  host: string,
  path: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: key.id, iss: "cdp", uris: [`${method} ${host}${path}`] };
  const nonce = randomBytes(16).toString("hex");
  const sign = (alg: "EdDSA" | "ES256", signer: CryptoKey | Uint8Array) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg, kid: key.id, typ: "JWT", nonce })
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 120)
      .sign(signer);
  // EC first, by whether the PKCS#8 import takes it, as `generateJwt` decides.
  const ec = await importPKCS8(key.secret, "ES256").catch(() => null);
  if (ec !== null) return sign("ES256", ec);
  const raw = Buffer.from(key.secret, "base64");
  if (raw.length !== 64) throw new Error("CDP_API_KEY_SECRET is neither a PEM EC key nor a base64 Ed25519 key");
  const jwk = {
    kty: "OKP",
    crv: "Ed25519",
    d: raw.subarray(0, 32).toString("base64url"),
    x: raw.subarray(32).toString("base64url"),
  };
  return sign("EdDSA", (await importJWK(jwk, "EdDSA")) as CryptoKey);
}
