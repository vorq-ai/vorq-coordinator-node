import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hashMessage, serializeErc6492Signature, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ApiError } from "../src/api/errors.js";
import {
  decodeSignIn,
  signInMessage,
  verifySignIn,
  type SignInContext,
} from "../src/api/siwx.js";
import { erc1271CallGas, ERC6492_GAS } from "../src/chain/owner-sig.js";
import {
  bareRevert,
  refusedCall,
  stubChain,
  testConfig,
  unreachableEndpoint,
  type StubChain,
  type StubOptions,
} from "./support/stub-chain.js";
import { encodeSignIn, OTHER, SIGNER, signInPayload, SIWX_DOMAIN, type SignInPayload } from "./support/siwx.js";

/**
 * `SIGN-IN-WITH-X`: every rule, in order, and the shared vector.
 */

const CHAIN_ID = 8453;
const NOW = Date.parse("2026-11-24T12:00:00.000Z");

const context = (over: Partial<SignInContext> = {}): SignInContext => ({
  domains: [SIWX_DOMAIN, "vorq.co"],
  chainId: CHAIN_ID,
  chain: undefined,
  now: NOW,
  ...over,
});

const payload = (over: Partial<Parameters<typeof signInPayload>[1]> = {}) =>
  signInPayload(SIGNER, { chainId: CHAIN_ID, issuedAt: NOW, ...over });

/** The refusal `verifySignIn` throws, or a failure. */
async function refusal(header: string | undefined, ctx = context()): Promise<ApiError> {
  try {
    await verifySignIn(header, ctx);
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("the header was accepted");
}

/** Refused 401 `invalid_sign_in`, naming `param`. */
async function expectRefused(header: string | undefined, param: string, ctx = context()) {
  const error = await refusal(header, ctx);
  expect(error.status).toBe(401);
  expect(error.code).toBe("invalid_sign_in");
  expect(error.param).toBe(param);
}

describe("SIGN-IN-WITH-X", () => {
  it("signs in the address a valid header names, with no RPC", async () => {
    expect(await verifySignIn(encodeSignIn(await payload()), context())).toBe(SIGNER.address);
  });

  it("accepts a lowercase address and a statement", async () => {
    const signed = await payload({ statement: "Sign in to VORQ." });
    const header = encodeSignIn({ ...signed, address: signed.address.toLowerCase() });
    expect(await verifySignIn(header, context())).toBe(SIGNER.address);
  });

  describe("the header itself", () => {
    it("refuses a missing header", async () => {
      await expectRefused(undefined, "sign-in-with-x");
      await expectRefused("", "sign-in-with-x");
    });

    it("refuses what is not base64(JSON) of an object", async () => {
      await expectRefused("not base64!", "sign-in-with-x");
      await expectRefused(Buffer.from("{nope").toString("base64"), "sign-in-with-x");
      await expectRefused(Buffer.from("[1]").toString("base64"), "sign-in-with-x");
    });

    it("refuses an unknown field, a missing one, and a wrong version or type", async () => {
      const good = await payload();
      await expectRefused(encodeSignIn({ ...good, resources: [] }), "resources");
      const { nonce: _, ...noNonce } = good;
      await expectRefused(encodeSignIn(noNonce), "nonce");
      await expectRefused(encodeSignIn({ ...good, version: "2" }), "version");
      await expectRefused(encodeSignIn({ ...good, type: "eip1271" }), "type");
    });

    it("refuses a time not in toISOString form, which would sign a different text", async () => {
      const good = await payload();
      await expectRefused(encodeSignIn({ ...good, issuedAt: "2026-11-24T12:00:00Z" }), "issuedAt");
    });
  });

  describe("rule 1: domain and uri", () => {
    it("refuses a domain this node does not list", async () => {
      const header = encodeSignIn(await payload({ domain: "evil.example" }));
      await expectRefused(header, "domain");
    });

    it("refuses a uri whose host is not the domain", async () => {
      const header = encodeSignIn(await payload({ uri: "https://evil.example/login" }));
      await expectRefused(header, "uri");
    });
  });

  it("rule 2: refuses a chain other than the deployment's", async () => {
    await expectRefused(encodeSignIn(await payload({ chainId: 1 })), "chainId");
  });

  describe("rule 3: time", () => {
    it("takes an issuedAt inside the skew and refuses one past it", async () => {
      expect(await verifySignIn(encodeSignIn(await payload({ issuedAt: NOW + 60_000 })), context())).toBe(
        SIGNER.address,
      );
      await expectRefused(encodeSignIn(await payload({ issuedAt: NOW + 61_000 })), "issuedAt");
    });

    it("refuses an expired header, at the expiry itself", async () => {
      const header = encodeSignIn(await payload({ issuedAt: NOW - 300_000, ttlSeconds: 300 }));
      await expectRefused(header, "expirationTime");
    });

    it("takes a 1 h lifetime and refuses one second more", async () => {
      expect(await verifySignIn(encodeSignIn(await payload({ ttlSeconds: 3600 })), context())).toBe(
        SIGNER.address,
      );
      await expectRefused(encodeSignIn(await payload({ ttlSeconds: 3601 })), "expirationTime");
    });
  });

  describe("rule 4: the signature", () => {
    const WALLET = "0x000000000000000000000000000000000000c0de";
    const WALLET_SUM = "0x000000000000000000000000000000000000c0DE";
    const FLOOR = 1234n;
    const config = testConfig();

    /** A stub chain at {@link FLOOR}; `wallet` answers `isValidSignature` when it carries code. */
    function chainFor(options: StubOptions = {}) {
      const stub = stubChain(config, options);
      stub.chain.saw(FLOOR);
      return stub;
    }
    const deployed = (answer: () => unknown, more: StubOptions = {}) =>
      chainFor({ code: { [WALLET]: "0x6080" }, views: { isValidSignature: answer }, ...more });
    const methods = (stub: StubChain) => stub.requests.map((r) => r.method);

    it("refuses another key's signature for an address with no code, reading only its code", async () => {
      const mine = await payload();
      const theirs = await signInPayload(OTHER, { chainId: CHAIN_ID, issuedAt: NOW });
      const forged: SignInPayload = { ...mine, signature: theirs.signature };
      const stub = chainFor();
      await expectRefused(encodeSignIn(forged), "signature", context({ chain: stub.chain }));
      expect(methods(stub)).toEqual(["eth_getCode"]);
    });

    it("refuses a signature over different fields", async () => {
      const signed = await payload();
      const stub = chainFor();
      await expectRefused(encodeSignIn({ ...signed, nonce: "ffffffffffffffff" }), "signature", context({ chain: stub.chain }));
    });

    it("asks a deployed wallet ERC-1271 over the EIP-191 hash, at the floor, with SigCheck's gas", async () => {
      // A contract wallet whose owner key is SIGNER: the signature recovers to
      // the owner, never to the wallet, so only the wallet can accept it.
      const signed = await payload();
      const fields = { ...signed, address: WALLET };
      const seen: unknown[][] = [];
      const stub = chainFor({
        code: { [WALLET]: "0x6080" },
        views: { isValidSignature: (args: readonly unknown[]) => (seen.push([...args]), "0x1626ba7e") },
      });

      expect(await verifySignIn(encodeSignIn(fields), context({ chain: stub.chain }))).toBe(WALLET_SUM);
      expect(seen).toEqual([[hashMessage(signInMessage(fields)), signed.signature]]);
      const call = stub.requests.find((r) => r.method === "eth_call")!;
      const [tx, block] = call.params as [{ to: string; gas: Hex; data: Hex }, Hex];
      expect(tx.to.toLowerCase()).toBe(WALLET);
      expect(BigInt(tx.gas)).toBe(erc1271CallGas(tx.data));
      expect(block).toBe(`0x${FLOOR.toString(16)}`);
    });

    it("asks a deployed wallet about the signature inside an ERC-6492 wrapper, as SigCheck does", async () => {
      const signed = await payload();
      const fields = { ...signed, address: WALLET };
      const wrapped = serializeErc6492Signature({
        address: "0x00000000000000000000000000000000000fac70",
        data: "0xdeadbeef",
        signature: signed.signature as Hex,
      });
      const seen: unknown[][] = [];
      const stub = chainFor({
        code: { [WALLET]: "0x6080" },
        views: { isValidSignature: (args: readonly unknown[]) => (seen.push([...args]), "0x1626ba7e") },
      });
      expect(await verifySignIn(encodeSignIn({ ...fields, signature: wrapped }), context({ chain: stub.chain }))).toBe(
        WALLET_SUM,
      );
      expect(seen).toEqual([[hashMessage(signInMessage(fields)), signed.signature]]);
    });

    it("refuses, 401, a signature that ends in the ERC-6492 magic and is not a wrapper", async () => {
      const signed = await payload();
      const malformed = `0x1234${"6492".repeat(16)}` as Hex;
      const header = encodeSignIn({ ...signed, address: WALLET, signature: malformed });
      await expectRefused(header, "signature", context({ chain: deployed(() => "0x1626ba7e").chain }));
    });

    it("refuses a deployed wallet that answers anything but the magic, or reverts", async () => {
      const header = encodeSignIn({ ...(await payload()), address: WALLET });
      await expectRefused(header, "signature", context({ chain: deployed(() => "0xffffffff").chain }));
      const reverting = deployed(() => {
        throw bareRevert();
      });
      await expectRefused(header, "signature", context({ chain: reverting.chain }));
    });

    it("answers 503 retryably, never 401, when the wallet's read or its code read fails", async () => {
      const header = encodeSignIn({ ...(await payload()), address: WALLET });
      for (const stub of [
        deployed(() => "0x1626ba7e", { callError: unreachableEndpoint }),
        chainFor({ codeError: unreachableEndpoint }),
      ]) {
        const error = await refusal(header, context({ chain: stub.chain }));
        expect(error.status).toBe(503);
      }
    });

    describe("an ERC-6492 signature from an address with no code", () => {
      const FACTORY = "0x00000000000000000000000000000000000fac70";
      async function wrappedHeader() {
        const signed = await payload();
        const fields = { ...signed, address: WALLET };
        const wrapped = serializeErc6492Signature({
          address: FACTORY,
          data: "0xdeadbeef",
          signature: signed.signature as Hex,
        });
        return { fields, wrapped, header: encodeSignIn({ ...fields, signature: wrapped }) };
      }

      it("asks the deployless validator, at the floor, with its own gas", async () => {
        const { fields, wrapped, header } = await wrappedHeader();
        const seen: unknown[][] = [];
        const stub = chainFor({ erc6492: (args) => (seen.push([...args]), "0x01") });

        expect(await verifySignIn(header, context({ chain: stub.chain }))).toBe(WALLET_SUM);
        expect(seen).toEqual([[WALLET_SUM, hashMessage(signInMessage(fields)), wrapped]]);
        const call = stub.requests.find((r) => r.method === "eth_call")!;
        const [tx, block] = call.params as [{ to?: string; gas: Hex }, Hex];
        expect(tx.to).toBeUndefined();
        expect(BigInt(tx.gas)).toBe(ERC6492_GAS);
        expect(block).toBe(`0x${FLOOR.toString(16)}`);
      });

      it("refuses 401 when the validator answers 0, reverts or runs out of gas", async () => {
        const { header } = await wrappedHeader();
        for (const answer of [
          () => "0x00" as Hex,
          () => {
            throw bareRevert();
          },
          () => {
            throw refusedCall("out of gas");
          },
        ]) {
          await expectRefused(header, "signature", context({ chain: chainFor({ erc6492: answer }).chain }));
        }
      });

      it("answers 503 retryably, never 401, when the endpoint does not answer or refuses the read", async () => {
        // viem's own `verifyMessage` answers `false` — a 401 — for both.
        const { header } = await wrappedHeader();
        for (const failure of [unreachableEndpoint, () => refusedCall("rate limited", -32005)]) {
          const stub = chainFor({ erc6492: () => "0x01", callError: failure });
          const error = await refusal(header, context({ chain: stub.chain }));
          expect(error.status).toBe(503);
          expect(stub.requests.some((r) => r.method === "eth_call")).toBe(true);
        }
      });
    });

    it("answers 503 for a contract wallet on a node with no chain", async () => {
      const signed = await payload();
      const header = encodeSignIn({ ...signed, address: WALLET });
      expect((await refusal(header)).status).toBe(503);
    });
  });
});

describe("siwx-v1.json", () => {
  const VECTORS = JSON.parse(
    readFileSync(fileURLToPath(new URL("./vectors/siwx-v1.json", import.meta.url)), "utf8"),
  ) as {
    private_key: `0x${string}`;
    address: string;
    key_order: string[];
    max_lifetime_seconds: number;
    sync_statement: string;
    cases: Array<{
      name: string;
      payload: SignInPayload;
      message: string;
      signature: string;
      header_json: string;
      header: string;
    }>;
  };
  const account = privateKeyToAccount(VECTORS.private_key);

  it("names the key's address and this node's lifetime cap", () => {
    expect(account.address).toBe(VECTORS.address);
    expect(VECTORS.max_lifetime_seconds).toBe(3600);
  });

  it.each(VECTORS.cases.map((c) => [c.name, c] as const))("%s: text, signature and header agree", async (_, c) => {
    // The header decodes to the payload, and the payload to the exact text.
    expect(Buffer.from(c.header, "base64").toString("utf8")).toBe(c.header_json);
    expect(JSON.stringify(c.payload, VECTORS.key_order)).toBe(c.header_json);
    expect(decodeSignIn(c.header)).toEqual(c.payload);
    expect(signInMessage(c.payload)).toBe(c.message);
    expect(await account.signMessage({ message: c.message })).toBe(c.signature);
    expect(c.payload.signature).toBe(c.signature);

    // And the node signs it in, inside its window.
    const address = await verifySignIn(c.header, {
      domains: [c.payload.domain],
      chainId: Number(c.payload.chainId.split(":")[1]),
      chain: undefined,
      now: Date.parse(c.payload.issuedAt),
    });
    expect(address).toBe(VECTORS.address);
  });
});
