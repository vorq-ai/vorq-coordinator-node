import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

/**
 * Writes `meta-sdk/vectors/siwx-v1.json` — the `SIGN-IN-WITH-X` header every
 * client, the daemon and this node must agree on byte for byte: fields → the
 * EIP-4361 text → the `personal_sign` signature → the header.
 *
 * Deterministic: a fixed key, fixed fields, and RFC 6979 signatures, so a re-run
 * that changes the file means the format changed. Distributed by `make siwx`.
 *
 * Run: `npm run gen:siwx`. Set `SIWX_VECTORS_OUT` to write elsewhere.
 */

const OUT_PATH =
  process.env.SIWX_VECTORS_OUT ??
  fileURLToPath(new URL("../../vectors/siwx-v1.json", import.meta.url));

/** Anvil key #0 — a published test key, never a credential. */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = privateKeyToAccount(KEY);

/** The header's JSON keys, in the order the header is serialised. */
const ORDER = [
  "domain",
  "address",
  "uri",
  "version",
  "chainId",
  "type",
  "nonce",
  "issuedAt",
  "expirationTime",
  "statement",
  "signature",
];

const CASES = [
  {
    name: "api-host",
    note: "A key signer: the API host as domain, a 5-minute header, no statement.",
    fields: {
      domain: "api.vorq.co",
      uri: "https://api.vorq.co",
      chainId: 8453,
      nonce: "a1b2c3d4e5f60718",
      issuedAt: "2026-11-24T12:00:00.000Z",
      expirationTime: "2026-11-24T12:05:00.000Z",
    },
  },
  {
    name: "private-host-with-port",
    note: "A provider calling the private host: a port in domain and uri.",
    fields: {
      domain: "coordinator.railway.internal:8402",
      uri: "http://coordinator.railway.internal:8402",
      chainId: 8453,
      nonce: "Zz09Yy18Xx27Ww36",
      issuedAt: "2026-11-24T12:00:00.000Z",
      expirationTime: "2026-11-24T12:05:00.000Z",
    },
  },
  {
    name: "browser-with-statement",
    note: "The browser signer: the page origin, a statement, the full 1 h lifetime.",
    fields: {
      domain: "vorq.co",
      uri: "https://vorq.co",
      chainId: 8453,
      nonce: "0f1e2d3c4b5a6978",
      issuedAt: "2026-11-24T12:00:00.000Z",
      expirationTime: "2026-11-24T13:00:00.000Z",
      statement: "Sign in to VORQ.",
    },
  },
];

const cases = [];
for (const { name, note, fields } of CASES) {
  const message = createSiweMessage({
    domain: fields.domain,
    address: account.address,
    statement: fields.statement,
    uri: fields.uri,
    version: "1",
    chainId: fields.chainId,
    nonce: fields.nonce,
    issuedAt: new Date(fields.issuedAt),
    expirationTime: new Date(fields.expirationTime),
  });
  const signature = await account.signMessage({ message });
  const payload = {
    domain: fields.domain,
    address: account.address,
    uri: fields.uri,
    version: "1",
    chainId: `eip155:${fields.chainId}`,
    type: "eip191",
    nonce: fields.nonce,
    issuedAt: fields.issuedAt,
    expirationTime: fields.expirationTime,
    ...(fields.statement === undefined ? {} : { statement: fields.statement }),
    signature,
  };
  const headerJson = JSON.stringify(payload, ORDER);
  cases.push({
    name,
    note,
    payload,
    message,
    signature,
    header_json: headerJson,
    header: Buffer.from(headerJson, "utf8").toString("base64"),
  });
}

const vectors = {
  version: 1,
  description:
    "SIGN-IN-WITH-X: base64 of the compact UTF-8 JSON `header_json` (keys in `key_order`, " +
    "`statement` only when present). `message` is the EIP-4361 text rebuilt from `payload`, " +
    "signed with EIP-191 personal_sign by `private_key`.",
  private_key: KEY,
  address: account.address,
  key_order: ORDER,
  max_lifetime_seconds: 3600,
  cases,
};

writeFileSync(OUT_PATH, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`wrote ${OUT_PATH}`);
