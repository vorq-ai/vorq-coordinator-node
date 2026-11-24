import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

/**
 * Signing in, as a client does it: an EIP-4361 message over fixed fields,
 * signed with `personal_sign`, sent as `SIGN-IN-WITH-X: base64(JSON)`.
 */

/** The one domain every test config lists in `siwxDomains`. */
export const SIWX_DOMAIN = "api.vorq.test";

/** Test keys whose addresses tests need to know: anvil #8 and #9. */
export const SIGNER_KEY = "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97" as const;
export const OTHER_KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6" as const;
export const SIGNER = privateKeyToAccount(SIGNER_KEY);
export const OTHER = privateKeyToAccount(OTHER_KEY);

/** The signer's address as the 20 bytes the store keys rows on. */
export const bytesOf = (account: PrivateKeyAccount): Buffer =>
  Buffer.from(account.address.slice(2), "hex");

export interface SignInFields {
  domain?: string;
  uri?: string;
  chainId: number;
  /** Unix ms. */
  issuedAt?: number;
  ttlSeconds?: number;
  nonce?: string;
  statement?: string;
}

export interface SignInPayload {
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

/** The decoded header, signed. */
export async function signInPayload(
  account: { address: `0x${string}`; signMessage: PrivateKeyAccount["signMessage"] },
  fields: SignInFields,
): Promise<SignInPayload> {
  const domain = fields.domain ?? SIWX_DOMAIN;
  const uri = fields.uri ?? `https://${domain}`;
  const issuedAt = new Date(fields.issuedAt ?? Date.now());
  const expirationTime = new Date(issuedAt.getTime() + (fields.ttlSeconds ?? 300) * 1000);
  const nonce = fields.nonce ?? "abcdef0123456789";
  const message = createSiweMessage({
    domain,
    address: account.address,
    statement: fields.statement,
    uri,
    version: "1",
    chainId: fields.chainId,
    nonce,
    issuedAt,
    expirationTime,
  });
  const signature = await account.signMessage({ message });
  return {
    domain,
    address: account.address,
    uri,
    version: "1",
    chainId: `eip155:${fields.chainId}`,
    type: "eip191",
    nonce,
    issuedAt: issuedAt.toISOString(),
    expirationTime: expirationTime.toISOString(),
    ...(fields.statement === undefined ? {} : { statement: fields.statement }),
    signature,
  };
}

/** A payload as the header carries it. */
export const encodeSignIn = (payload: object): string =>
  Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

/** `{ "sign-in-with-x": … }` for `app.inject`. */
export async function signIn(
  account: PrivateKeyAccount,
  fields: SignInFields,
): Promise<{ "sign-in-with-x": string }> {
  return { "sign-in-with-x": encodeSignIn(await signInPayload(account, fields)) };
}
