import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { decodeFunctionData, getAddress, hashTypedData, serializeErc6492Signature, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { importJWK, jwtVerify, decodeProtectedHeader } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { jobRegistryAbi } from "../src/abi/jobRegistry.js";
import { buildApp } from "../src/api/app.js";
import type { Config } from "../src/config.js";
import type { Db } from "../src/db/db.js";
import type { Indexer, IndexerStatus } from "../src/index/indexer.js";
import { cdpJwt } from "../src/x402.js";
import { OTHER, SIGNER } from "./support/siwx.js";
import { ADDRESSES, refusedBroadcast, stubChain, testConfig, type Simulate, type StubOptions } from "./support/stub-chain.js";

/**
 * `POST /v1/deposits/x402/{owner}`: the x402 top-up.
 *
 * Driven against the canned endpoint, an empty store and a stub facilitator on
 * a local port, so every assertion is about what the node offered, what it
 * asked the facilitator, and what it relayed.
 */

const OWNER = getAddress(`0x${"0a".repeat(20)}`);
const PAYER = SIGNER.address;
/** `JobRegistry.depositAddress(OWNER)`, as the stub registry answers it. */
const BOX = getAddress(`0x${"b0".repeat(20)}`);
const SETTLE_TX = `0x${"5e".repeat(32)}` as Hex;
const NONCE = `0x${"9a".repeat(32)}` as Hex;
const FIVE = 5_000_000n;

const stubIndexer = (): Indexer => ({
  coldStart: async () => undefined,
  poll: async () => undefined,
  status: async (): Promise<IndexerStatus> => ({ cursor: 9n, head: 9n, ready: true, forked: null }),
  start: async () => undefined,
  stop: async () => undefined,
});

/** The store the balance body reads: no open orders and no sync calls. */
const emptyDb = (): Db => {
  const query = (async (text: string) => {
    if (text.includes("FROM jobs") || text.includes("FROM sync_holds")) return { rows: [] };
    throw new Error(`stubDb: unexpected query ${text}`);
  }) as unknown as Db["query"];
  return { query, tx: (fn) => fn({ query }), migrate: async () => undefined, close: async () => undefined };
};

/** A facilitator on a local port: what it was asked, and what it answers. */
interface StubFacilitator {
  url: string;
  calls: { path: string; body: Record<string, unknown>; authorization: string | undefined }[];
  verify: () => { status: number; body: unknown };
  settle: () => { status: number; body: unknown };
}

const facilitator: StubFacilitator = {
  url: "",
  calls: [],
  verify: () => ({ status: 200, body: { isValid: true, payer: PAYER } }),
  settle: () => ({ status: 200, body: { success: true, payer: PAYER, transaction: SETTLE_TX, network: "eip155:97" } }),
};
let server: Server;

beforeAll(async () => {
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      facilitator.calls.push({ path, body: JSON.parse(text), authorization: request.headers.authorization });
      const answer = path.endsWith("/verify") ? facilitator.verify() : facilitator.settle();
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  facilitator.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/platform/v2/x402`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  facilitator.calls = [];
  facilitator.verify = () => ({ status: 200, body: { isValid: true, payer: PAYER } });
  facilitator.settle = () => ({
    status: 200,
    body: { success: true, payer: PAYER, transaction: SETTLE_TX, network: "eip155:97" },
  });
});

function build(
  options: { spent?: () => boolean; simulate?: () => Simulate; chain?: Partial<StubOptions>; config?: Partial<Config> } = {},
) {
  const base = testConfig();
  const config = testConfig({
    x402: { ...base.x402, facilitatorUrl: facilitator.url },
    ...options.config,
  });
  const stub = stubChain(config, {
    tokenBalance: { [OWNER.toLowerCase()]: 4_998_000n },
    views: {
      feeBps: 100,
      gasFee: 10_000n,
      depositFee: 2_000n,
      depositAddress: () => BOX,
      authorizationState: () => options.spent?.() ?? false,
    },
    simulate: options.simulate,
    ...options.chain,
  });
  app = buildApp({ db: emptyDb(), indexer: stubIndexer(), config, chain: stub.chain });
  return { app, stub, config };
}

const url = (amount = "5", owner: string = OWNER) => `/v1/deposits/x402/${owner}?amount=${amount}`;

const decode = (header: unknown) => JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));

/** What the door offers for 5 USD, as a stock client echoes it into `accepted`. */
const OFFER = {
  scheme: "exact",
  network: `eip155:${ADDRESSES.chainId}`,
  amount: "5000000",
  asset: getAddress(ADDRESSES.usdc),
  payTo: BOX,
  maxTimeoutSeconds: 300,
  extra: { name: ADDRESSES.tokenDomain.name, version: ADDRESSES.tokenDomain.version },
};

const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The `TransferWithAuthorization` an `exact` payment signs, under the token's domain. */
const transferOf = (authorization: Record<string, string>) => ({
  domain: {
    name: ADDRESSES.tokenDomain.name,
    version: ADDRESSES.tokenDomain.version,
    chainId: ADDRESSES.chainId,
    verifyingContract: getAddress(ADDRESSES.usdc),
  },
  types: TRANSFER_TYPES,
  primaryType: "TransferWithAuthorization" as const,
  message: {
    from: authorization.from as Hex,
    to: authorization.to as Hex,
    value: BigInt(authorization.value!),
    validAfter: BigInt(authorization.validAfter!),
    validBefore: BigInt(authorization.validBefore!),
    nonce: authorization.nonce as Hex,
  },
});

/** A payment for the offer, signed by `signer` (the payer's key) unless `signature` is given. */
async function payment(
  overrides: {
    accepted?: Record<string, unknown>;
    authorization?: Record<string, string>;
    signer?: PrivateKeyAccount;
    signature?: (authorization: Record<string, string>) => Hex | Promise<Hex>;
  } = {},
) {
  const authorization: Record<string, string> = {
    from: PAYER,
    to: BOX,
    value: "5000000",
    validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + 300),
    nonce: NONCE,
    ...overrides.authorization,
  };
  const signature =
    overrides.signature !== undefined
      ? await overrides.signature(authorization)
      : await (overrides.signer ?? SIGNER).signTypedData(transferOf(authorization));
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: `https://api.vorq.test${url()}` },
      accepted: { ...OFFER, ...overrides.accepted },
      payload: { signature, authorization },
      extensions: {},
    }),
  ).toString("base64");
}

const pay = async (header?: string, target = url()) =>
  app!.inject({ method: "POST", url: target, headers: { "payment-signature": header ?? (await payment()) } });

const sweeps = (stub: ReturnType<typeof stubChain>) =>
  stub.relayed.filter((data) => decodeFunctionData({ abi: jobRegistryAbi, data }).functionName === "sweep");

describe("POST /v1/deposits/x402/{owner} — the offer", () => {
  it("answers 402 with a v2 PaymentRequired in PAYMENT-REQUIRED, paying the owner's deposit address", async () => {
    build();
    const res = await app!.inject({ method: "POST", url: url() });
    expect(res.statusCode).toBe(402);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json().error).toMatchObject({ code: "payment_required" });

    const required = decode(res.headers["payment-required"]);
    expect(required).toMatchObject({
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: { url: `https://api.vorq.test/v1/deposits/x402/${OWNER}?amount=5`, mimeType: "application/json" },
      accepts: [OFFER],
    });
    expect(required.resource.description.length).toBeLessThanOrEqual(500);

    const bazaar = required.extensions.bazaar;
    expect(bazaar.routeTemplate).toBe("/v1/deposits/x402/:owner");
    expect(bazaar.info.input).toEqual({
      type: "http",
      method: "POST",
      bodyType: "json",
      body: {},
      queryParams: { amount: "5" },
      pathParams: { owner: OWNER },
    });
    expect(bazaar.info.output.example).toEqual({
      owner: OWNER,
      balance: "4.998",
      deposit_fee: "0.002",
      exit_at: null,
    });
    const validate = new Ajv2020({ strict: false }).compile(bazaar.schema);
    expect(validate(bazaar.info), JSON.stringify(validate.errors)).toBe(true);
    expect(facilitator.calls).toHaveLength(0);
  });

  it("refuses an amount under X402_MIN_TOPUP_USD, and a malformed one, before reading the chain", async () => {
    const { stub } = build();
    for (const [amount, code] of [
      ["4.999999", "amount_below_minimum"],
      ["5.0000001", null],
      ["five", null],
      ["-5", null],
    ] as const) {
      const res = await app!.inject({ method: "POST", url: url(amount) });
      expect(res.statusCode, amount).toBe(400);
      expect(res.json().error).toMatchObject({ param: "amount", code });
    }
    expect(stub.requests.filter((r) => r.method === "eth_call")).toHaveLength(0);
  });
});

describe("POST /v1/deposits/x402/{owner} — the payment", () => {
  it("verifies, settles, sweeps once and answers the on-chain balance with PAYMENT-RESPONSE", async () => {
    const { stub } = build();
    const res = await pay();
    expect(res.statusCode).toBe(200);
    // Chain state only: what the wallet's orders and sync calls reserve is not this door's to tell.
    expect(res.json()).toEqual({
      owner: OWNER,
      balance: "4.998",
      deposit_fee: "0.002",
      exit_at: null,
    });
    expect(decode(res.headers["payment-response"])).toEqual({
      success: true,
      transaction: SETTLE_TX,
      network: `eip155:${ADDRESSES.chainId}`,
      payer: PAYER,
    });

    expect(facilitator.calls.map((call) => call.path)).toEqual(["/platform/v2/x402/verify", "/platform/v2/x402/settle"]);
    for (const call of facilitator.calls) {
      expect(call.body).toMatchObject({ x402Version: 2, paymentRequirements: OFFER });
      expect((call.body.paymentPayload as { accepted: unknown }).accepted).toEqual(OFFER);
      expect(call.authorization).toBeUndefined();
    }
    const swept = sweeps(stub);
    expect(swept).toHaveLength(1);
    expect(decodeFunctionData({ abi: jobRegistryAbi, data: swept[0]! }).args).toEqual([OWNER]);
    // The settlement's receipt is waited for before the sweep is simulated.
    const order = stub.requests.map((r) => r.method);
    expect(order.indexOf("eth_getTransactionReceipt")).toBeLessThan(order.indexOf("eth_sendRawTransaction"));
  });

  it("refuses a payment for another address, asset or amount before any facilitator call", async () => {
    const { stub } = build();
    const other = getAddress(`0x${"cc".repeat(20)}`);
    const cases: [Parameters<typeof payment>[0], string][] = [
      [{ accepted: { payTo: other } }, "accepted.payTo"],
      [{ accepted: { asset: other } }, "accepted.asset"],
      [{ accepted: { amount: "6000000" } }, "accepted.amount"],
      [{ accepted: { network: "eip155:1" } }, "accepted.network"],
      [{ accepted: { extra: { name: "USD Coin", version: "2" } } }, "accepted.extra"],
      [{ authorization: { to: other } }, "payload.authorization.to"],
      [{ authorization: { value: "4000000" } }, "payload.authorization.value"],
    ];
    for (const [overrides, field] of cases) {
      const res = await pay(await payment(overrides));
      expect(res.statusCode, field).toBe(400);
      expect(res.json().error).toMatchObject({ code: "payment_mismatch", param: field });
    }
    // A payment for 5 USD at the 6 USD door is the same refusal.
    const res = await pay(await payment(), url("6"));
    expect(res.json().error).toMatchObject({ code: "payment_mismatch", param: "accepted.amount" });

    const malformed = await pay("not base64!");
    expect(malformed.json().error).toMatchObject({ code: "payment_malformed" });
    expect(facilitator.calls).toHaveLength(0);
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("refuses a payment outside its window, not the payer's, or from a payer short of it, before the facilitator", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Parameters<typeof payment>[0], RegExp][] = [
      ["expired", { authorization: { validBefore: String(now - 1) } }, /expires in under 6 seconds/],
      ["3 s from its deadline", { authorization: { validBefore: String(now + 3) } }, /expires in under 6 seconds/],
      ["not yet valid", { authorization: { validAfter: String(now + 60) } }, /not valid yet/],
      ["another key's signature", { signer: OTHER }, /not the payer's/],
      ["a signature over other terms", { signature: () => SIGNER.signTypedData(transferOf({
        from: PAYER, to: BOX, value: "6000000", validAfter: "0", validBefore: String(now + 300), nonce: NONCE,
      })) }, /not the payer's/],
      ["bytes that are no signature", { signature: () => `0x${"ab".repeat(65)}` }, /not the payer's/],
    ];
    const { stub } = build();
    for (const [name, overrides, message] of cases) {
      const res = await pay(await payment(overrides));
      expect(res.statusCode, name).toBe(402);
      expect(res.json().error, name).toMatchObject({ code: "payment_invalid" });
      expect(res.json().error.message, name).toMatch(message);
      expect(decode(res.headers["payment-required"]).accepts, name).toEqual([OFFER]);
    }
    expect(facilitator.calls).toHaveLength(0);
    expect(stub.broadcasts).toHaveLength(0);

    const short = build({ chain: { tokenBalance: { [OWNER.toLowerCase()]: 4_998_000n, [PAYER.toLowerCase()]: 4_999_999n } } });
    const res = await pay();
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toMatchObject({ code: "payment_invalid", message: expect.stringMatching(/less than the amount/) });
    expect(facilitator.calls).toHaveLength(0);
    expect(short.stub.broadcasts).toHaveLength(0);
  });

  it("takes a contract wallet's ERC-1271 signature, asked from the token, and an undeployed wallet's ERC-6492 one", async () => {
    const WALLET = getAddress(`0x${"c1".repeat(20)}`);
    const seen: unknown[][] = [];
    const { stub } = build({
      chain: {
        code: { [WALLET.toLowerCase()]: "0x6080" },
        views: {
          feeBps: 100,
          gasFee: 10_000n,
          depositFee: 2_000n,
          depositAddress: () => BOX,
          authorizationState: () => false,
          isValidSignature: (args: readonly unknown[]) => (seen.push([...args]), "0x1626ba7e"),
        },
      },
    });
    const signature = `0x${"5a".repeat(100)}` as Hex;
    let signed: Record<string, string> = {};
    const deployed = await pay(
      await payment({ authorization: { from: WALLET }, signature: (authorization) => ((signed = authorization), signature) }),
    );
    expect(deployed.statusCode, deployed.body).toBe(200);
    expect(seen).toEqual([[hashTypedData(transferOf(signed)), signature]]);
    const asked = stub.requests.find(
      (r) => r.method === "eth_call" && (r.params as [{ to?: string }])[0].to?.toLowerCase() === WALLET.toLowerCase(),
    )!;
    expect((asked.params as [{ from?: string }])[0].from?.toLowerCase()).toBe(ADDRESSES.usdc.toLowerCase());
    expect(facilitator.calls.map((call) => call.path.split("/").pop())).toEqual(["verify", "settle"]);

    const UNDEPLOYED = getAddress(`0x${"c2".repeat(20)}`);
    const validated: unknown[][] = [];
    build({ chain: { erc6492: (args) => (validated.push([...args]), "0x01") } });
    const wrapped = serializeErc6492Signature({
      address: "0x00000000000000000000000000000000000fac70",
      data: "0xdeadbeef",
      signature: `0x${"5b".repeat(65)}`,
    });
    const undeployed = await pay(
      await payment({ authorization: { from: UNDEPLOYED, nonce: `0x${"9c".repeat(32)}` }, signature: () => wrapped }),
    );
    expect(undeployed.statusCode, undeployed.body).toBe(200);
    expect(validated).toHaveLength(1);
    expect(validated[0]![0]).toBe(UNDEPLOYED);
    expect(validated[0]![2]).toBe(wrapped);
  });

  it("reads the payer's balance before its signature: a short contract wallet is never asked", async () => {
    const WALLET = getAddress(`0x${"c3".repeat(20)}`);
    const seen: unknown[][] = [];
    const { stub } = build({
      chain: {
        code: { [WALLET.toLowerCase()]: "0x6080" },
        tokenBalance: { [OWNER.toLowerCase()]: 4_998_000n, [WALLET.toLowerCase()]: 0n },
        views: {
          feeBps: 100,
          gasFee: 10_000n,
          depositFee: 2_000n,
          depositAddress: () => BOX,
          authorizationState: () => false,
          isValidSignature: (args: readonly unknown[]) => (seen.push([...args]), "0x1626ba7e"),
        },
      },
    });
    const res = await pay(
      await payment({ authorization: { from: WALLET }, signature: () => `0x${"5a".repeat(100)}` }),
    );
    expect(res.statusCode).toBe(402);
    expect(res.json().error.message).toMatch(/less than the amount/);
    expect(seen).toHaveLength(0);
    expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(0);
    expect(facilitator.calls).toHaveLength(0);
  });

  it("answers a verify refusal with a fresh 402 offer, and settles and sweeps nothing", async () => {
    facilitator.verify = () => ({ status: 200, body: { isValid: false, invalidReason: "insufficient_funds", payer: PAYER } });
    const { stub } = build();
    const res = await pay();
    expect(res.statusCode).toBe(402);
    expect(res.headers["x-vorq-retryable"]).toBe("false");
    expect(res.json().error).toMatchObject({ code: "payment_invalid" });
    expect(decode(res.headers["payment-required"]).error).toMatch(/insufficient_funds/);
    expect(facilitator.calls.map((call) => call.path.split("/").pop())).toEqual(["verify"]);
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("answers a settle refusal 402 with PAYMENT-RESPONSE, and sweeps nothing", async () => {
    facilitator.settle = () => ({
      status: 400,
      body: { success: false, errorReason: "invalid_exact_evm_payload_authorization_valid_before", transaction: "", network: "eip155:97" },
    });
    const { stub } = build();
    const res = await pay();
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toMatchObject({ code: "payment_failed" });
    expect(decode(res.headers["payment-response"])).toMatchObject({
      success: false,
      errorReason: "invalid_exact_evm_payload_authorization_valid_before",
      transaction: "",
    });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("answers a facilitator with no verdict 503 facilitator_unavailable, retryably, and sweeps nothing", async () => {
    const { stub } = build();
    facilitator.verify = () => ({ status: 500, body: "upstream exploded" });
    const verify = await pay();
    expect(verify.statusCode).toBe(503);
    expect(verify.headers["x-vorq-retryable"]).toBe("true");
    expect(verify.json().error).toMatchObject({ type: "facilitator_unavailable", code: "facilitator_unreachable" });

    facilitator.verify = () => ({ status: 200, body: { isValid: true } });
    facilitator.settle = () => ({ status: 401, body: { message: "unauthorized" } });
    const settle = await pay();
    expect(settle.statusCode).toBe(503);
    expect(settle.json().error).toMatchObject({ type: "facilitator_unavailable", code: "settle_indeterminate" });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("names a failed receipt wait by its first line: a chain error's other lines stay in the node", async () => {
    build({ chain: { receiptMissing: true } });
    await app!.ready();
    const header = await payment();
    // The receipt wait is 60 s of polling; the clock is faked and stepped, with
    // real I/O (the facilitator is a loopback server) let through between steps.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      let answer: Awaited<ReturnType<typeof pay>> | undefined;
      void pay(header).then((response) => (answer = response));
      for (let step = 0; answer === undefined && step < 400; step++) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (answer === undefined) throw new Error("the payment was not answered");

      expect(answer.statusCode).toBe(503);
      expect(answer.json().error).toMatchObject({ code: "sweep_pending" });
      expect(answer.json().error.message).toMatch(/has not landed \(Timed out while waiting for transaction[^\n]*\)\. Send the same/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a sweep that fails after the settle as retryable sweep_pending, and the retry credits once", async () => {
    let spent = false;
    let refuse = true;
    const { stub } = build({
      spent: () => spent,
      chain: { sendError: () => (refuse ? refusedBroadcast("nonce too low") : undefined) },
    });
    const first = await pay();
    expect(first.statusCode).toBe(503);
    expect(first.headers["x-vorq-retryable"]).toBe("true");
    expect(first.json().error).toMatchObject({ code: "sweep_pending" });
    expect(first.json().error.message).toContain(`payment settled (${SETTLE_TX})`);
    expect(stub.broadcasts).toHaveLength(0);

    // The facilitator settled: the authorization now reads spent on the token.
    spent = true;
    refuse = false;
    const calls = facilitator.calls.length;
    const retry = await pay();
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ owner: OWNER, balance: "4.998" });
    expect(facilitator.calls).toHaveLength(calls);
    expect(sweeps(stub)).toHaveLength(1);
  });

  it("answers the balance and relays nothing when the credit already landed", async () => {
    const { stub } = build({
      spent: () => true,
      simulate: () => ({ kind: "revert", errorName: "BadDepositValue" }),
    });
    const res = await pay();
    expect(res.statusCode).toBe(200);
    expect(decode(res.headers["payment-response"])).toMatchObject({ success: true, transaction: "" });
    expect(stub.simulated).toHaveLength(1);
    expect(stub.broadcasts).toHaveLength(0);
    expect(facilitator.calls).toHaveLength(0);
  });

  it("sweeps nothing and takes no money-limit slot for less than the minimum at the deposit address", async () => {
    let spent = true;
    const balances = { [OWNER.toLowerCase()]: 4_998_000n, [BOX.toLowerCase()]: 2_001n };
    const { stub } = build({ spent: () => spent, config: { moneyRateLimit: 1 }, chain: { tokenBalance: balances } });
    // Dust at the address, and a header naming an authorization already spent.
    for (let i = 0; i < 3; i += 1) {
      const res = await pay();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ owner: OWNER, balance: "4.998", deposit_fee: "0.002", exit_at: null });
    }
    expect(stub.simulated).toHaveLength(0);
    expect(stub.broadcasts).toHaveLength(0);
    expect(facilitator.calls).toHaveLength(0);

    // The owner's one slot is still free for a real top-up.
    spent = false;
    balances[BOX.toLowerCase()] = 5_000_000n;
    expect((await pay(await payment({ authorization: { nonce: `0x${"9d".repeat(32)}` } }))).statusCode).toBe(200);
    expect(sweeps(stub)).toHaveLength(1);
  });

  it("refuses a wallet at MONEY_RATE_LIMIT before its payment moves", async () => {
    build({ config: { moneyRateLimit: 1 } });
    expect((await pay()).statusCode).toBe(200);
    const calls = facilitator.calls.length;
    const second = await pay(await payment({ authorization: { nonce: `0x${"9b".repeat(32)}` } }));
    expect(second.statusCode).toBe(429);
    expect(second.json().error.type).toBe("rate_limit_exceeded");
    expect(facilitator.calls).toHaveLength(calls);
  });

  it("signs every facilitator request with a CDP JWT when a key is configured", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const jwk = privateKey.export({ format: "jwk" });
    const secret = Buffer.concat([Buffer.from(jwk.d!, "base64url"), Buffer.from(jwk.x!, "base64url")]).toString("base64");
    const base = testConfig();
    build({ config: { x402: { ...base.x402, facilitatorUrl: facilitator.url, cdpApiKey: { id: "key-1", secret } } } });
    expect((await pay()).statusCode).toBe(200);

    const host = new URL(facilitator.url).host;
    const verifier = await importJWK(publicKey.export({ format: "jwk" }) as never, "EdDSA");
    for (const call of facilitator.calls) {
      const token = call.authorization!.replace(/^Bearer /, "");
      const { payload } = await jwtVerify(token, verifier);
      expect(payload).toMatchObject({ sub: "key-1", iss: "cdp", uris: [`POST ${host}${call.path}`] });
      expect((payload.exp ?? 0) - (payload.nbf ?? 0)).toBe(120);
      expect(decodeProtectedHeader(token)).toMatchObject({ alg: "EdDSA", kid: "key-1", typ: "JWT" });
    }
  });
});

describe("cdpJwt", () => {
  it("signs an EC PKCS#8 key ES256", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const token = await cdpJwt({ id: "key-2", secret: pem }, "POST", "api.cdp.coinbase.com", "/platform/v2/x402/settle");
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "ES256", kid: "key-2" });
  });

  it("refuses a secret that is neither key form", async () => {
    await expect(cdpJwt({ id: "k", secret: "c2hvcnQ=" }, "POST", "h", "/p")).rejects.toThrow(/neither a PEM EC key/);
  });
});
