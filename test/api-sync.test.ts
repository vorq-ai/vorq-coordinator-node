import type { FastifyInstance } from "fastify";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  getAddress,
  hashTypedData,
  keccak256,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  zeroHash,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobRegistryAbi } from "../src/abi/jobRegistry.js";
import { buildApp } from "../src/api/app.js";
import { fundsOf, underOwnerFunds } from "../src/api/funding.js";
import { MAX_QUEUE_DEPTH } from "../src/api/queue.js";
import { recoverStrict } from "../src/chain/owner-sig.js";
import type { Config } from "../src/config.js";
import { openDb, type Db } from "../src/db/db.js";
import type { Indexer, IndexerStatus } from "../src/index/indexer.js";
import { reduceRange } from "../src/index/reducer.js";
import {
  startSyncSettleKeeper,
  syncSettleTick,
  settlerOf,
  SYNC_DUE_SLACK_MS,
  SYNC_RETRY_MAX_MS,
  SYNC_RETRY_MS,
  type ForeignProposal,
  type SyncSettleOptions,
  type SyncSettleState,
} from "../src/keepers/sync-settle.js";
import { syncCallTypedData, syncKeyTypedData } from "../src/orders.js";
import { batchArgs, batchHash, readBatch, type WriteOff } from "../src/sync.js";
import { OTHER, SIGNER, signIn } from "./support/siwx.js";
import {
  ADDRESSES,
  refusedBroadcast,
  stubChain,
  testConfig,
  type Simulate,
  type StubOptions,
} from "./support/stub-chain.js";

/**
 * The sync tier: the provider's hold and charge doors and the caller's
 * `vorq-balance` payment, direct and by session key, the caller's read, the
 * reservation every funds decision sees, the settlement keeper's
 * propose-then-settle with proofs and write-offs, and the index's
 * `SyncSettled` and alarm. Against Postgres, because the ledger is the
 * database, and the canned endpoint, so "nothing went on chain" is the absence
 * of a broadcast.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_SCHEMA = "vorq_sync_test";

/** The provider daemon: anvil #9, operating provider 1. */
const DAEMON = OTHER;
/** Another provider's operator, for provider 2. */
const STRANGER = privateKeyToAccount(generatePrivateKey());
/** The caller. */
const CALLER = SIGNER;
/** A browser session's throwaway key. */
const SESSION = privateKeyToAccount(generatePrivateKey());
const ENDPOINT = "https://provider-a.vorq.test";

/** The sync ask: $2 and $8 per 1M units, at 6 decimals. */
const RATE_IN = 2_000_000n;
const RATE_OUT = 8_000_000n;
/** 1000 in, 500 out: cap 6000, fee ceiling 60 at 100 bps, so the lock is 6060. */
const UNITS = { units_in: 1000, units_out: 500 };
const LOCK = 6060n;
/** `SYNC_CONSENT`, as the stub chain answers it. */
const CONSENT = 259_200n;

/** The requirement the hold door names for a call at {@link LOCK} on provider 1. */
const REQUIREMENT = {
  scheme: "vorq-balance",
  network: `eip155:${ADDRESSES.chainId}`,
  amount: LOCK.toString(),
  asset: getAddress(ADDRESSES.usdc),
  payTo: getAddress(ADDRESSES.jobRegistry),
  maxTimeoutSeconds: 300,
  extra: { name: "VORQ Jobs", version: "2", provider: 1, consentSecs: Number(CONSENT) },
};

const daemon = await signIn(DAEMON, { chainId: ADDRESSES.chainId });
const stranger = await signIn(STRANGER, { chainId: ADDRESSES.chainId });

const bytes = (address: string): Buffer => Buffer.from(address.slice(2), "hex");
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));
const HOURS = 3600n;
const randomNonce = (): Hex => bytesToHex(randomBytes(32));
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const readyIndexer = (): Indexer => ({
  coldStart: async () => undefined,
  poll: async () => undefined,
  status: async (): Promise<IndexerStatus> => ({ cursor: 9n, head: 9n, ready: true, forked: null }),
  start: async () => undefined,
  stop: async () => undefined,
});

interface PaymentFields {
  /** Who signs the `SyncCall`: the owner's key for a direct call (the caller unless given), the session key for a session. */
  signer?: PrivateKeyAccount;
  owner?: Address;
  provider?: number;
  /** `accepted.amount` and the signed cap, atomic. */
  amount?: bigint;
  expiry?: bigint;
  nonce?: Hex;
  /** Replaces the signature as sent. */
  signature?: (signed: Hex) => string;
  /** A session: `grantor` (the caller unless given) signs a `SyncKey` naming `key` (the signer unless given). */
  session?: { grantor?: PrivateKeyAccount; key?: Address };
  /** Members laid over `accepted`. */
  accepted?: Record<string, unknown>;
  /** Members laid over `payload`. */
  payload?: Record<string, unknown>;
  /** Top-level members added. */
  top?: Record<string, unknown>;
}

/** A `PAYMENT-SIGNATURE` value: a `vorq-balance` payload for provider 1, capped at 0.01, a full consent. */
async function paymentOf(fields: PaymentFields = {}) {
  const session = fields.session;
  const signer = fields.signer ?? (session === undefined ? CALLER : SESSION);
  const owner = fields.owner ?? (session === undefined ? signer.address : (session.grantor ?? CALLER).address);
  const call = {
    owner,
    provider: fields.provider ?? 1,
    cap: fields.amount ?? 10_000n,
    expiry: fields.expiry ?? nowSeconds() + CONSENT,
    nonce: fields.nonce ?? randomNonce(),
  };
  const signed = await signer.signTypedData(syncCallTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, call));
  const signature = fields.signature?.(signed) ?? signed;
  const keySignature =
    session === undefined
      ? undefined
      : await (session.grantor ?? CALLER).signTypedData(
          syncKeyTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, {
            owner,
            key: session.key ?? signer.address,
            expiry: call.expiry,
          }),
        );
  const value = {
    x402Version: 2,
    accepted: {
      ...REQUIREMENT,
      amount: call.cap.toString(),
      extra: { ...REQUIREMENT.extra, provider: call.provider },
      ...fields.accepted,
    },
    payload: {
      owner,
      expiry: Number(call.expiry),
      nonce: call.nonce,
      signature,
      ...(keySignature === undefined ? {} : { keySignature }),
      ...fields.payload,
    },
    ...fields.top,
  };
  return { call, signature, keySignature, value, header: base64(JSON.stringify(value)) };
}

const paymentHeader = async (fields: PaymentFields = {}) => (await paymentOf(fields)).header;

/** The calls the node made to view `functionName`. */
const viewCalls = (stub: ReturnType<typeof stubChain>, functionName: string) =>
  stub.requests
    .filter((r) => r.method === "eth_call")
    .map((r) => (r.params as [{ to?: Hex; data?: Hex }])[0])
    .filter((call) => call.to !== undefined && call.data !== undefined)
    .filter((call) => {
      try {
        return decodeFunctionData({ abi: jobRegistryAbi, data: call.data! }).functionName === functionName;
      } catch {
        return false;
      }
    });

describe.skipIf(!TEST_DATABASE_URL)("the sync tier", () => {
  let db: Db;
  let app: FastifyInstance | undefined;

  /** Mutable chain state the stub reads on every call. */
  const chainState = { balance: 20_000n, landed: 0n, exitAt: 0n };

  beforeAll(async () => {
    const options = encodeURIComponent(`-c search_path=${TEST_SCHEMA}`);
    const url = TEST_DATABASE_URL as string;
    db = openDb(`${url}${url.includes("?") ? "&" : "?"}options=${options}`);
    await db.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    await db.migrate();
  });

  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.close();
  });

  beforeEach(async () => {
    for (const table of ["sync_holds", "providers", "provider_endpoints", "asks_chain", "jobs"]) {
      await db.query(`DELETE FROM ${table}`);
    }
    await db.query("INSERT INTO providers (provider_id, operator) VALUES (1, $1), (2, $2)", [
      bytes(DAEMON.address),
      bytes(STRANGER.address),
    ]);
    await db.query("INSERT INTO provider_endpoints (provider_id, url) VALUES (1, $1)", [ENDPOINT]);
    await db.query("INSERT INTO asks_chain VALUES (1, 7, 0, $1, $2), (1, 8, 3600, $1, $2)", [
      RATE_IN.toString(),
      RATE_OUT.toString(),
    ]);
    Object.assign(chainState, { balance: 20_000n, landed: 0n, exitAt: 0n });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  function stubOptions(extra: Partial<StubOptions> = {}): StubOptions {
    return {
      views: {
        feeBps: 100,
        gasFee: 10_000n,
        depositFee: 2_000n,
        balanceOf: () => chainState.balance,
        syncSeq: () => chainState.landed,
        exitAt: () => chainState.exitAt,
        // Every operator this suite does not seed is no provider on chain either.
        idOf: 0,
      },
      ...extra,
    };
  }

  function build(config: Config = testConfig(), extra: Partial<StubOptions> = {}) {
    const stub = stubChain(config, stubOptions(extra));
    app = buildApp({ db, indexer: readyIndexer(), config, chain: stub.chain });
    return { app, stub, config };
  }

  /** A hold, with a fresh direct payment unless the body names `payment` (`undefined` sends none). */
  const hold = async (body: Record<string, unknown> = {}, headers = daemon) =>
    app!.inject({
      method: "POST",
      url: "/sync/holds",
      headers,
      payload: {
        ...("payment" in body ? {} : { payment: await paymentHeader() }),
        model_id: 7,
        ...UNITS,
        ...body,
      },
    });

  const holdCount = async () => (await db.query<{ n: bigint }>("SELECT count(*) AS n FROM sync_holds")).rows[0]!.n;

  const charge = (id: string, body: Record<string, unknown> = {}, headers = daemon) =>
    app!.inject({
      method: "POST",
      url: `/sync/holds/${id}/charge`,
      headers,
      payload: { prompt_tok: 600, cached_tok: 200, completion_tok: 100, rate_in_cached: "1", ...body },
    });

  const available = async (config: Config, stub: ReturnType<typeof stubChain>) =>
    (await fundsOf(stub.chain, db, config.addresses.jobRegistry, CALLER.address, 100, BigInt(Math.floor(Date.now() / 1000))))
      .available;

  /** `402 invalid_payment` with the call's requirement, and no new hold taken. */
  async function refusedPayment(res: Awaited<ReturnType<typeof hold>>, message?: RegExp, held = 0n) {
    expect(res.statusCode, res.body).toBe(402);
    expect(res.json()).toEqual({
      error: { message: expect.any(String), type: "invalid_request_error", param: "payment", code: "invalid_payment" },
      accepts: [REQUIREMENT],
    });
    if (message !== undefined) expect(res.json().error.message).toMatch(message);
    expect(await holdCount()).toBe(held);
  }

  describe("POST /sync/holds", () => {
    it("locks cap + cap × fee_bps out of the caller's balance, and sends nothing", async () => {
      const { stub } = build();
      const res = await hold();
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toMatchObject({ owner: CALLER.address, lock: "0.00606" });
      expect(body.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 1700);
      expect(stub.broadcasts).toHaveLength(0);
      const { rows } = await db.query("SELECT owner, provider_id, model_id, lock, state FROM sync_holds");
      expect(rows).toEqual([{ owner: bytes(CALLER.address), provider_id: 1n, model_id: 7n, lock: LOCK, state: 0 }]);
    });

    it("never lets concurrent holds exceed available", async () => {
      const { stub } = build();
      // 20 000 covers three locks of 6060 and not a fourth. Eight is the funds
      // queue's depth per owner (`MAX_QUEUE_DEPTH`).
      const answers = await Promise.all(Array.from({ length: MAX_QUEUE_DEPTH }, () => hold()));
      const codes = answers.map((res) => res.statusCode).sort();
      expect(codes).toEqual([201, 201, 201, 402, 402, 402, 402, 402]);
      expect(stub.maxInFlight).toBeGreaterThan(1);
      expect(await holdCount()).toBe(3n);
    });

    it("answers no payment with 402 payment_required and the call's requirement", async () => {
      build();
      const res = await hold({ payment: undefined });
      expect(res.statusCode).toBe(402);
      expect(res.headers["x-vorq-retryable"]).toBe("false");
      expect(res.json()).toEqual({
        error: { message: expect.any(String), type: "invalid_request_error", param: null, code: "payment_required" },
        accepts: [REQUIREMENT],
      });
      expect(await holdCount()).toBe(0n);
    });

    it("answers a short balance with the pinned 402 body, the requirement and topup_url", async () => {
      chainState.balance = 6059n;
      build();
      const res = await hold();
      expect(res.statusCode).toBe(402);
      expect(res.headers["x-vorq-retryable"]).toBe("false");
      expect(res.json()).toEqual({
        error: {
          message: expect.any(String),
          type: "invalid_request_error",
          param: null,
          code: "insufficient_funds",
        },
        accepts: [REQUIREMENT],
        owner: CALLER.address,
        available: "0.006059",
        lock: "0.00606",
        topup_url: `https://api.vorq.test/v1/deposits/x402/${CALLER.address}`,
      });
      expect(res.json().error.message).not.toMatch(/sign-in/);
    });

    it("refuses a model with no sync ask, and a provider with no listed endpoint, with no_sync_ask", async () => {
      build();
      for (const model_id of [8, 9]) {
        const res = await hold({ model_id });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatchObject({ param: "model_id", code: "no_sync_ask" });
      }
      // Ahead of the payment: no payment is still no_sync_ask.
      expect((await hold({ model_id: 8, payment: undefined })).json().error.code).toBe("no_sync_ask");
      await db.query("DELETE FROM provider_endpoints");
      const res = await hold();
      expect(res.json().error).toMatchObject({ param: "model_id", code: "no_sync_ask" });
    });

    it("refuses a daemon that operates no provider, and one with no sign-in", async () => {
      build();
      const nobody = await signIn(privateKeyToAccount(generatePrivateKey()), { chainId: ADDRESSES.chainId });
      const res = await hold({}, nobody);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("not_registered");
      const bare = await app!.inject({ method: "POST", url: "/sync/holds", payload: {} });
      expect(bare.statusCode).toBe(401);
    });

    it("gives an exiting wallet no new hold, and still charges the one it holds", async () => {
      build();
      const first = (await hold()).json();
      chainState.exitAt = 1_900_000_000n;
      const refused = await hold();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe("owner_exiting");
      const charged = await charge(first.id);
      expect(charged.statusCode).toBe(200);
      expect(charged.json()).toEqual({ id: first.id, charge: "0.0018", fee: "0.000018", released: "0.004242" });
    });

    it("answers an exiting wallet that is also short of funds owner_exiting, not insufficient_funds", async () => {
      chainState.balance = 6059n;
      chainState.exitAt = 1_900_000_000n;
      build();
      const refused = await hold();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe("owner_exiting");
      expect(await holdCount()).toBe(0n);
    });
  });

  describe("a direct payment", () => {
    it("stores the call with its proof, draws on the whole balance, and reads no code", async () => {
      const { stub } = build();
      const { call, signature, header } = await paymentOf();
      const res = await hold({ payment: header });
      expect(res.statusCode).toBe(201);
      const { rows } = await db.query("SELECT nonce, cap, expiry, sig, key_sig FROM sync_holds");
      expect(rows).toEqual([{ nonce: bytes(call.nonce), cap: 10_000n, expiry: call.expiry, sig: bytes(signature), key_sig: null }]);
      expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(0);
      expect(stub.broadcasts).toHaveLength(0);
    });

    it("takes a nonce once per owner, whatever its hex case", async () => {
      build();
      const nonce = `0x${"ab".repeat(32)}` as Hex;
      const header = await paymentHeader({ nonce });
      expect((await hold({ payment: header })).statusCode).toBe(201);
      for (const again of [header, await paymentHeader({ nonce: `0x${"AB".repeat(32)}` as Hex })]) {
        await refusedPayment(await hold({ payment: again }), /already paid for a call/, 1n);
      }
      // Another wallet's call may carry the same nonce.
      expect((await hold({ payment: await paymentHeader({ signer: STRANGER, nonce }) })).statusCode).toBe(201);
    });

    it("takes an amount at the lock, and refuses one below it", async () => {
      build();
      await refusedPayment(
        await hold({ payment: await paymentHeader({ amount: LOCK - 1n }) }),
        /^payment: accepted\.amount 6059 is below this call's lock of 6060/,
      );
      expect((await hold({ payment: await paymentHeader({ amount: LOCK }) })).statusCode).toBe(201);
    });

    it("takes an expiry within 5 minutes short of a full consent and 1 minute past it, and nothing outside", async () => {
      build();
      const at = (offset: bigint) => paymentHeader({ expiry: nowSeconds() + CONSENT + offset });
      await refusedPayment(await hold({ payment: await at(-310n) }), /stale or its consent is short/);
      await refusedPayment(await hold({ payment: await at(70n) }), /a consent lasts accepted\.extra\.consentSecs/);
      expect((await hold({ payment: await at(-290n) })).statusCode).toBe(201);
      expect((await hold({ payment: await at(50n) })).statusCode).toBe(201);
    });

    it("refuses an accepted that names another scheme, network, token, registry or provider", async () => {
      build();
      const cases: [PaymentFields, string][] = [
        [{ accepted: { scheme: "exact" } }, "scheme"],
        [{ accepted: { network: "eip155:1" } }, "network"],
        [{ accepted: { asset: STRANGER.address } }, "asset"],
        [{ accepted: { payTo: STRANGER.address } }, "payTo"],
        [{ provider: 2 }, "extra.provider"],
        [{ accepted: { extra: { ...REQUIREMENT.extra, provider: "1" } } }, "extra.provider"],
      ];
      for (const [fields, field] of cases) {
        await refusedPayment(
          await hold({ payment: await paymentHeader(fields) }),
          new RegExp(`accepted\\.${field.replace(".", "\\.")} does not match this call's requirement`),
        );
      }
      // Addresses compare as addresses; members the node does not check are ignored.
      const loose = await paymentHeader({
        accepted: {
          asset: ADDRESSES.usdc.toLowerCase(),
          payTo: ADDRESSES.jobRegistry.toUpperCase().replace("0X", "0x"),
          maxTimeoutSeconds: 60,
          extra: { provider: 1 },
        },
      });
      expect((await hold({ payment: loose })).statusCode).toBe(201);
    });

    it("refuses an empty, undecodable or misshapen payment, and ignores resource and extensions", async () => {
      build();
      const { value } = await paymentOf();
      const json = (over: Record<string, unknown>) => base64(JSON.stringify({ ...value, ...over }));
      const payload = (over: Record<string, unknown>) => json({ payload: { ...value.payload, ...over } });
      const accepted = (over: Record<string, unknown>) => json({ accepted: { ...value.accepted, ...over } });
      const cases: [string, RegExp][] = [
        ["", /standard padded base64/],
        ["not base64!", /standard padded base64/],
        [`${base64(JSON.stringify(value))}=`, /standard padded base64/],
        [base64("x".repeat(5000)), /standard padded base64/],
        [base64("not json"), /not base64 of UTF-8 JSON/],
        [base64("[1]"), /must decode to a JSON object/],
        [json({ extra: 1 }), /unknown key extra/],
        [json({ x402Version: 1 }), /x402Version must be 2/],
        [json({ accepted: "x" }), /accepted must be an object/],
        [json({ payload: null }), /payload must be an object/],
        [accepted({ amount: "0.01" }), /atomic integer string/],
        [accepted({ amount: "010000" }), /atomic integer string/],
        [accepted({ amount: 10_000 }), /atomic integer string/],
        [accepted({ amount: (2n ** 128n).toString() }), /fits a uint128/],
        [accepted({ extra: undefined }), /extra\.provider/],
        [payload({ spend: true }), /unknown key payload\.spend/],
        [payload({ owner: "0x1234" }), /payload\.owner/],
        [payload({ expiry: String(value.payload.expiry) }), /payload\.expiry/],
        [payload({ expiry: 1.5 }), /payload\.expiry/],
        [payload({ nonce: value.payload.nonce.slice(0, 64) }), /payload\.nonce/],
        [payload({ signature: value.payload.signature.slice(0, 130) }), /payload\.signature/],
        [payload({ keySignature: "0x" }), /payload\.keySignature/],
      ];
      for (const [payment, message] of cases) await refusedPayment(await hold({ payment }), message);
      const extended = json({ resource: { url: `${ENDPOINT}/v1/chat/completions` }, extensions: { anything: {} } });
      expect((await hold({ payment: extended })).statusCode).toBe(201);
    });

    it("refuses a signature by another key, a 66-byte one, and v = 0", async () => {
      build();
      await refusedPayment(
        await hold({ payment: await paymentHeader({ signer: STRANGER, owner: CALLER.address }) }),
        /does not recover to/,
      );
      await refusedPayment(await hold({ payment: await paymentHeader({ signature: (sig) => `${sig}00` }) }), /65-byte/);
      const vZero = (sig: Hex) => `${sig.slice(0, 130)}${(Number.parseInt(sig.slice(130), 16) - 27).toString(16).padStart(2, "0")}`;
      await refusedPayment(await hold({ payment: await paymentHeader({ signature: vZero }) }), /does not recover to/);
    });

    it("refuses a contract wallet's payment, and asks the chain nothing about it", async () => {
      const WALLET = getAddress("0x000000000000000000000000000000000000c0de");
      const { stub } = build(testConfig(), {
        code: { [WALLET.toLowerCase()]: "0x6080" },
        views: { ...stubOptions().views, isValidSignature: "0x1626ba7e" },
      });
      await refusedPayment(
        await hold({ payment: await paymentHeader({ owner: WALLET }) }),
        /a contract wallet cannot make sync calls/,
      );
      expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(0);
      expect(viewCalls(stub, "isValidSignature")).toHaveLength(0);
    });
  });

  describe("a session payment", () => {
    it("takes a call the session key signed under the wallet's SyncKey, and stores both signatures", async () => {
      const { stub } = build();
      const { call, signature, keySignature, header } = await paymentOf({ session: {} });
      const res = await hold({ payment: header });
      expect(res.statusCode).toBe(201);
      expect(res.json().owner).toBe(CALLER.address);
      const { rows } = await db.query("SELECT owner, nonce, cap, expiry, sig, key_sig FROM sync_holds");
      expect(rows).toEqual([
        {
          owner: bytes(CALLER.address),
          nonce: bytes(call.nonce),
          cap: 10_000n,
          expiry: call.expiry,
          sig: bytes(signature),
          key_sig: bytes(keySignature!),
        },
      ]);
      expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(0);
    });

    it("takes a session with at least half its consent left, and nothing shorter or past the consent", async () => {
      build();
      const at = (expiry: bigint) => paymentHeader({ session: {}, expiry });
      await refusedPayment(await hold({ payment: await at(nowSeconds() + CONSENT / 2n - 10n) }), /less than half/);
      await refusedPayment(await hold({ payment: await at(nowSeconds() + CONSENT + 70n) }), /past now/);
      expect((await hold({ payment: await at(nowSeconds() + CONSENT / 2n + 10n) })).statusCode).toBe(201);
    });

    it("refuses a keySignature by another wallet, and one over another key", async () => {
      build();
      await refusedPayment(
        await hold({ payment: await paymentHeader({ session: { grantor: STRANGER }, owner: CALLER.address }) }),
        /keySignature does not recover to .*a contract wallet cannot make sync calls/,
      );
      await refusedPayment(
        await hold({ payment: await paymentHeader({ session: { key: STRANGER.address } }) }),
        new RegExp(`keySignature does not recover to ${CALLER.address} over SyncKey\\{key: ${SESSION.address}`),
      );
    });

    it("refuses a session call whose signature recovers nothing", async () => {
      build();
      const vZero = (sig: Hex) => `${sig.slice(0, 130)}00`;
      await refusedPayment(
        await hold({ payment: await paymentHeader({ session: {}, signature: vZero }) }),
        /the signature does not recover/,
      );
    });
  });

  describe("POST /sync/holds/{id}/charge", () => {
    it("prices the usage by the settlement rule and releases the rest", async () => {
      const { stub, config } = build();
      const { id } = (await hold()).json();
      expect(await available(config, stub)).toBe(20_000n - LOCK);
      // 400 × 2 + 200 × 1 + 100 × 8 = 1.8e9 / 1e6 = 1800; fee 18.
      const res = await charge(id);
      expect(res.json()).toEqual({ id, charge: "0.0018", fee: "0.000018", released: "0.004242" });
      expect(await available(config, stub)).toBe(20_000n - 1818n);
      const { rows } = await db.query("SELECT state, charge, fee, usage FROM sync_holds");
      expect(rows).toEqual([
        {
          state: 1,
          charge: 1800n,
          fee: 18n,
          usage: { prompt_tok: 600, cached_tok: 200, completion_tok: 100, rate_in_cached: "1000000" },
        },
      ]);
      expect(stub.broadcasts).toHaveLength(0);
    });

    it("clamps a charge above the cap, and a cached rate above rate_in", async () => {
      build();
      const { id } = (await hold()).json();
      const res = await charge(id, { prompt_tok: 5000, cached_tok: 0, completion_tok: 9999, rate_in_cached: "5" });
      expect(res.json()).toEqual({ id, charge: "0.006", fee: "0.00006", released: "0" });
    });

    it("charges all-zero counts nothing and releases the whole lock", async () => {
      build();
      const { id } = (await hold()).json();
      const res = await charge(id, { prompt_tok: 0, cached_tok: 0, completion_tok: 0, rate_in_cached: null });
      expect(res.json()).toEqual({ id, charge: "0", fee: "0", released: "0.00606" });
    });

    it("answers a repeated charge with the stored figures", async () => {
      build();
      const { id } = (await hold()).json();
      const first = await charge(id);
      const again = await charge(id, { prompt_tok: 1000, cached_tok: 0, completion_tok: 500 });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
    });

    it("releases an expired hold and refuses its late charge with hold_expired", async () => {
      const { stub, config } = build();
      const { id } = (await hold()).json();
      await db.query("UPDATE sync_holds SET expires_at = $1", [Math.floor(Date.now() / 1000)]);
      expect(await available(config, stub)).toBe(20_000n);
      const res = await charge(id);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("hold_expired");
    });

    it("charges under the owner's funds queue, so a hold expiring meanwhile is refused, not charged", async () => {
      build();
      const { id } = (await hold()).json();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let queued!: Promise<void>;
      const holding = new Promise<void>((entered) => {
        queued = underOwnerFunds(CALLER.address, async () => {
          entered();
          await gate;
        });
      });
      await holding;
      const charging = charge(id);
      let answered = false;
      void charging.then(() => (answered = true));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(answered).toBe(false);
      // The hold expires while a funds decision for its owner is in flight; the charge, queued behind it, sees that.
      await db.query("UPDATE sync_holds SET expires_at = $1", [Math.floor(Date.now() / 1000)]);
      release();
      await queued;
      const res = await charging;
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("hold_expired");
    });

    it("answers 404 for an unknown id and for another provider's hold", async () => {
      build();
      const { id } = (await hold()).json();
      expect((await charge("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
      expect((await charge(id, {}, stranger)).statusCode).toBe(404);
    });

    it("refuses cached_tok above prompt_tok", async () => {
      build();
      const { id } = (await hold()).json();
      const res = await charge(id, { prompt_tok: 1, cached_tok: 2 });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.param).toBe("cached_tok");
    });
  });

  describe("GET /v1/sync/calls", () => {
    it("lists the signed-in wallet's locks and charges, newest first", async () => {
      build();
      const first = (await hold()).json();
      await charge(first.id);
      await db.query("UPDATE sync_holds SET created_at = created_at - 10");
      const second = (await hold()).json();
      const res = await app!.inject({
        method: "GET",
        url: "/v1/sync/calls",
        headers: await signIn(CALLER, { chainId: ADDRESSES.chainId }),
      });
      expect(res.statusCode).toBe(200);
      const { owner, calls } = res.json();
      expect(owner).toBe(CALLER.address);
      expect(calls.map((call: { id: string; state: string }) => [call.id, call.state])).toEqual([
        [second.id, "locked"],
        [first.id, "charged"],
      ]);
      expect(calls[1]).toMatchObject({
        provider_id: 1,
        model_id: 7,
        rate_in: "2",
        rate_out: "8",
        lock: "0.00606",
        charge: "0.0018",
        fee: "0.000018",
        usage: { prompt_tok: 600, cached_tok: 200, completion_tok: 100, rate_in_cached: "1" },
        batch_seq: null,
      });
      const other = await app!.inject({ method: "GET", url: "/v1/sync/calls", headers: daemon });
      expect(other.json().calls).toEqual([]);
    });
  });

  /**
   * A `JobRegistry` for the keeper: `proposeSync` and `settleSync` judged and
   * applied as the contract does, from the calldata the keeper sends — proofs
   * recovered with plain `ecrecover` against the chain's clock, a session's
   * through its `SyncKey`. A transaction's effect is applied when its receipt is
   * read, so a pending or dropped one changes nothing.
   */
  interface Registry {
    landed: bigint;
    /** `settlerEpoch`: every `setSettler` adds one, even one that sets the same address again. */
    epoch: number;
    delay: bigint;
    /** The chain's clock, unix seconds. */
    now: () => bigint;
    proposals: Map<bigint, { hash: Hex; epoch: number; at: bigint }>;
    /** `balanceOf`, by checksummed owner. Anything not named holds a thousand dollars. */
    balances: Record<string, bigint>;
  }

  const SETTLER = privateKeyToAccount(testConfig().settlerKey as Hex).address;
  const HASHED = getAbiItem({ abi: jobRegistryAbi, name: "proposeSync" }).inputs.slice(0, 3);

  function registry(over: Partial<Registry> = {}): Registry {
    return {
      landed: 0n,
      epoch: 0,
      delay: 12n * HOURS,
      now: nowSeconds,
      proposals: new Map(),
      balances: {},
      ...over,
    };
  }

  type Debit = { owner: Address; amount: bigint };
  type Credit = { providerId: number; amount: bigint };
  type Proof = { provider: number; cap: bigint; expiry: bigint; nonce: Hex; sig: Hex; keySig: Hex };

  const hashOf = (seq: bigint, debits: readonly Debit[], credits: readonly Credit[]) =>
    keccak256(encodeAbiParameters(HASHED, [seq, debits, credits]));
  const balanceIn = (reg: Registry, owner: string) => reg.balances[getAddress(owner)] ?? 1_000_000_000n;
  /** What `settleSync` takes from one line. */
  const takeOf = (reg: Registry, line: Debit) => {
    const balance = balanceIn(reg, line.owner);
    return line.amount < balance ? line.amount : balance;
  };

  /** `_checkProof`'s signer: the call's, or the wallet that granted the session key. */
  async function proofSigner(owner: Address, proof: Proof): Promise<string | null> {
    const call = { owner, provider: proof.provider, cap: proof.cap, expiry: proof.expiry, nonce: proof.nonce };
    const signer = await recoverStrict(hashTypedData(syncCallTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, call)), proof.sig);
    if (signer === null || proof.keySig === "0x") return signer;
    return recoverStrict(
      hashTypedData(syncKeyTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, { owner, key: signer, expiry: proof.expiry })),
      proof.keySig,
    );
  }

  async function judge(reg: Registry, functionName: string, args: readonly unknown[]): Promise<Simulate> {
    const revert = (errorName: string): Simulate => ({ kind: "revert", errorName });
    if (functionName === "proposeSync") {
      const [seq, debits, credits, proofs] = args as [bigint, Debit[], Credit[], Proof[]];
      if (seq <= reg.landed) return revert("BadSyncSeq");
      if (proofs.length !== debits.length) return revert("BadProofs");
      for (const [index, proof] of proofs.entries()) {
        if (reg.now() > proof.expiry) return revert("AlreadyExpired");
        if (proof.expiry > reg.now() + CONSENT + 600n) return revert("ExpiryTooFar");
        const owner = debits[index]!.owner;
        if ((await proofSigner(owner, proof))?.toLowerCase() !== owner.toLowerCase()) return revert("InvalidSyncSignature");
      }
      const p = reg.proposals.get(seq);
      if (p !== undefined && p.hash === hashOf(seq, debits, credits) && p.epoch === reg.epoch) {
        return revert("SyncAlreadyProposed");
      }
      return { kind: "ok" };
    }
    if (functionName === "settleSync") {
      const [seq, debits, credits, cuts] = args as [bigint, Debit[], Credit[], bigint[]];
      if (seq !== reg.landed + 1n) return revert("BadSyncSeq");
      const p = reg.proposals.get(seq);
      if (p === undefined || p.hash !== hashOf(seq, debits, credits) || p.epoch !== reg.epoch) {
        return revert("SyncNotProposed");
      }
      if (nowSeconds() < p.at + reg.delay) return revert("SyncNotDue");
      if (cuts.length !== credits.length) return revert("BadCuts");
      const debited = debits.reduce((sum, line) => sum + takeOf(reg, line), 0n);
      const shortfall = debits.reduce((sum, line) => sum + line.amount, 0n) - debited;
      if (credits.some((credit, index) => cuts[index]! > credit.amount)) return revert("BadCuts");
      const credited = credits.reduce((sum, credit, index) => sum + credit.amount - cuts[index]!, 0n);
      if (cuts.reduce((sum, cut) => sum + cut, 0n) > shortfall) return revert("BadCuts");
      if (credited > debited) return revert("CreditsExceedDebits");
    }
    return { kind: "ok" };
  }

  const logOf = (eventName: "SyncProposed" | "SyncSettled" | "SyncDebited", args: Record<string, unknown>, index: number) => {
    const event = getAbiItem({ abi: jobRegistryAbi as Abi, name: eventName }) as AbiEvent;
    const data = event.inputs.filter((input) => !input.indexed);
    return {
      address: ADDRESSES.jobRegistry,
      topics: encodeEventTopics({ abi: jobRegistryAbi, eventName, args } as never) as Hex[],
      data: encodeAbiParameters(data, data.map((input) => args[input.name!]) as never),
      blockNumber: "0x3e8",
      blockHash: `0x${"ab".repeat(32)}`,
      transactionHash: `0x${"cd".repeat(32)}`,
      transactionIndex: "0x0",
      logIndex: `0x${index.toString(16)}`,
      removed: false,
    };
  };

  const sum = (lines: readonly Debit[]) => lines.reduce((total, line) => total + line.amount, 0n);

  /** The effect of the `n`th broadcast, applied once, and its logs. */
  function land(reg: Registry, data: Hex, applied: Set<Hex>): unknown[] {
    const call = decodeFunctionData({ abi: jobRegistryAbi, data });
    if (call.functionName === "proposeSync") {
      const [seq, debits, credits] = call.args as unknown as [bigint, Debit[], Credit[]];
      const hash = hashOf(seq, debits, credits);
      if (!applied.has(data)) reg.proposals.set(seq, { hash, epoch: reg.epoch, at: nowSeconds() });
      applied.add(data);
      return [logOf("SyncProposed", { seq, hash, debited: sum(debits) }, 0)];
    }
    if (call.functionName === "settleSync") {
      const [seq, debits, credits, cuts] = call.args as unknown as [bigint, Debit[], Credit[], bigint[]];
      const takes = debits.map((line) => takeOf(reg, line));
      if (!applied.has(data)) {
        debits.forEach((line, index) => {
          reg.balances[getAddress(line.owner)] = balanceIn(reg, line.owner) - takes[index]!;
        });
        reg.landed = seq;
        reg.proposals.delete(seq);
      }
      applied.add(data);
      const fee =
        takes.reduce((total, take) => total + take, 0n) -
        credits.reduce((total, credit, index) => total + credit.amount - cuts[index]!, 0n);
      return [
        ...debits.map((line, index) => logOf("SyncDebited", { owner: line.owner, amount: takes[index]! }, index)),
        logOf("SyncSettled", { seq, fee }, debits.length),
      ];
    }
    return [];
  }

  /** A stub endpoint over `reg`. `beforeSimulate` runs ahead of each judgement, so state can move under the pass. */
  function chainFor(reg: Registry, extra: Partial<StubOptions> = {}, beforeSimulate: (functionName: string) => void = () => undefined) {
    const config = testConfig();
    const applied = new Set<Hex>();
    const stub: ReturnType<typeof stubChain> = stubChain(config, {
      ...stubOptions(),
      blockTimestamp: () => reg.now(),
      ...extra,
      views: {
        ...stubOptions().views,
        syncSeq: () => reg.landed,
        syncProposed: ([seq]: readonly unknown[]) => {
          const p = reg.proposals.get(seq as bigint);
          return p === undefined ? [zeroHash, 0, 0n] : [p.hash, p.epoch, p.at];
        },
        settlerEpoch: () => reg.epoch,
        balanceOf: ([owner]: readonly unknown[]) => balanceIn(reg, String(owner)),
        ...extra.views,
      },
      simulate: ({ functionName, args }) => {
        beforeSimulate(functionName);
        return judge(reg, functionName, args);
      },
      receiptLogs:
        extra.receiptLogs ?? (() => (extra.receiptStatus === "reverted" ? [] : land(reg, stub.relayed.at(-1)!, applied))),
    });
    return { stub, config, settler: settlerOf(stub.chain, config.settlerKey) };
  }

  type KeeperChain = ReturnType<typeof chainFor>;

  const pass = (
    reg: Registry,
    chain: KeeperChain,
    state: SyncSettleState = { sent: null },
    options: SyncSettleOptions = {},
  ) => syncSettleTick({ db, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT }, chain.settler, state, options);

  /** Every broadcast, decoded: a propose carries `proofs`, a settle `cuts`. */
  const sentCalls = (stub: ReturnType<typeof stubChain>) =>
    stub.relayed.map((data) => {
      const call = decodeFunctionData({ abi: jobRegistryAbi, data });
      const [seq, debits, credits, tail] = call.args as unknown as [bigint, Debit[], Credit[], unknown[]];
      return {
        functionName: call.functionName,
        seq,
        debits: [...debits],
        credits: [...credits],
        proofs: call.functionName === "proposeSync" ? [...(tail as Proof[])] : undefined,
        cuts: call.functionName === "settleSync" ? [...(tail as bigint[])] : undefined,
      };
    });

  /** Moves batch `seq`'s proposal back by the delay: it is due. */
  const due = (reg: Registry, seq: bigint) => {
    reg.proposals.get(seq)!.at -= reg.delay;
  };

  const wallet = () => privateKeyToAccount(generatePrivateKey());
  /** Three wallets in owner-byte order, so `A < B < C` as the batch sorts them. */
  const [KA, KB, KC] = [wallet(), wallet(), wallet()].sort((x, y) =>
    x.address.toLowerCase() < y.address.toLowerCase() ? -1 : 1,
  ) as [PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount];
  const A = KA.address;
  const B = KB.address;
  const C = KC.address;
  const S = wallet();
  const T = wallet();
  const KEYS = new Map<string, PrivateKeyAccount>([KA, KB, KC, S, T, CALLER].map((key) => [key.address, key]));

  /**
   * A charged hold, inserted as the charge door leaves it, with its owner's
   * `SyncCall` (expiring `expiry`, a full consent from now unless given),
   * signed by the owner's key, or by `session` under the owner's `SyncKey`.
   */
  async function charged(
    owner: string,
    providerId: number,
    amount: bigint,
    fee: bigint,
    options: { expiry?: bigint; state?: number; session?: PrivateKeyAccount } = {},
  ): Promise<{ nonce: Hex; sig: Hex; keySig: Hex | null; expiry: bigint }> {
    const key = KEYS.get(getAddress(owner));
    if (key === undefined) throw new Error(`no key for ${owner}`);
    const expiry = options.expiry ?? nowSeconds() + CONSENT;
    const call = { owner: key.address, provider: providerId, cap: 1_000_000n, expiry, nonce: randomNonce() };
    const sig = await (options.session ?? key).signTypedData(syncCallTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, call));
    const keySig =
      options.session === undefined
        ? null
        : await key.signTypedData(
            syncKeyTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, { owner: key.address, key: options.session.address, expiry }),
          );
    await db.query(
      `INSERT INTO sync_holds (owner, provider_id, model_id, rate_in, rate_out, units_in, units_out,
                               lock, state, charge, fee, created_at, expires_at, nonce, cap, expiry, sig, key_sig)
       VALUES ($1, $2, 7, 1, 1, 1, 1, $3, $4, $5, $6, 1, 2, $7, $8, $9, $10, $11)`,
      [
        bytes(owner),
        providerId,
        (amount + fee).toString(),
        options.state ?? 1,
        options.state === 0 ? null : amount.toString(),
        options.state === 0 ? null : fee.toString(),
        bytes(call.nonce),
        call.cap.toString(),
        expiry,
        bytes(sig),
        keySig === null ? null : bytes(keySig),
      ],
    );
    return { nonce: call.nonce, sig, keySig, expiry };
  }

  /** A settled hold of batch `seq`, as the index leaves it once `SyncSettled(seq)` is applied. Its signature is long expired. */
  async function settledIn(owner: string, seq: bigint): Promise<void> {
    await db.query(
      `INSERT INTO sync_holds (owner, provider_id, model_id, rate_in, rate_out, units_in, units_out,
                               lock, state, charge, fee, created_at, expires_at, batch_seq, nonce, cap, expiry, sig)
       VALUES ($1, 2, 7, 1, 1, 1, 1, 1010, 2, 1000, 10, 1, 2, $2, $3, 1010, 1, $4)`,
      [bytes(owner), seq.toString(), randomBytes(32), randomBytes(65)],
    );
  }

  const total = (rows: readonly { amount: bigint }[]) => rows.reduce((acc, row) => acc + row.amount, 0n);

  describe("the settlement keeper", () => {
    it("nets charges per owner and per provider, one proof each, proposes from the settler key, and moves nothing yet", async () => {
      await charged(A, 1, 1000n, 10n);
      await charged(A, 2, 500n, 5n);
      await charged(B, 1, 300n, 3n);
      await charged(B, 1, 0n, 0n);
      const reg = registry();
      const chain = chainFor(reg);

      expect(await pass(reg, chain)).toEqual({ landed: 0n, proposed: [1n], settled: [], waiting: null });
      const [call] = sentCalls(chain.stub);
      expect(chain.stub.relayed).toHaveLength(1);
      expect(call).toMatchObject({ functionName: "proposeSync", seq: 1n });
      expect(call!.debits).toEqual([
        { owner: A, amount: 1515n },
        { owner: B, amount: 303n },
      ]);
      expect(call!.proofs).toHaveLength(2);
      for (const [index, debit] of call!.debits.entries()) {
        expect(await proofSigner(debit.owner, call!.proofs![index]!)).toBe(debit.owner);
      }
      expect(call!.credits).toEqual([
        { providerId: 1, amount: 1300n },
        { providerId: 2, amount: 500n },
      ]);
      expect(total(call!.debits)).toBe(total(call!.credits) + 18n);
      // The hash the chain stores is the one this node computes for the batch.
      expect(reg.proposals.get(1n)!.hash).toBe(batchHash((await readBatch(db, 1n))!));
      expect(reg.landed).toBe(0n);

      const from = await recoverTransactionAddress({ serializedTransaction: chain.stub.broadcasts[0] as TransactionSerialized });
      expect(from).toBe(SETTLER);
      expect(chain.stub.simulatedFrom[0]?.toLowerCase()).toBe(from.toLowerCase());

      // The zero charge settles nothing and stays out of every batch.
      const { rows } = await db.query<{ charge: bigint; batch_seq: bigint | null }>(
        "SELECT charge, batch_seq FROM sync_holds ORDER BY charge",
      );
      expect(rows[0]).toEqual({ charge: 0n, batch_seq: null });
      expect(rows.slice(1).every((row) => row.batch_seq === 1n)).toBe(true);

      // A pass before the delay is up sends nothing.
      expect(await pass(reg, chain)).toEqual({ landed: 0n, proposed: [], settled: [], waiting: null });
      expect(chain.stub.broadcasts).toHaveLength(1);
    });

    it("says when the next batch to land is due: at the pass that proposes it and at each pass before it is", async () => {
      await charged(A, 1, 1000n, 10n);
      const reg = registry();
      const chain = chainFor(reg);
      const dues: bigint[] = [];
      const options = { onDue: (at: bigint) => dues.push(at) };

      await pass(reg, chain, { sent: null }, options);
      const at = reg.proposals.get(1n)!.at + reg.delay;
      expect(dues).toEqual([at]);
      await pass(reg, chain, { sent: null }, options);
      expect(dues).toEqual([at, at]);

      // Due: the pass settles it and names no time.
      due(reg, 1n);
      expect((await pass(reg, chain, { sent: null }, options))?.settled).toEqual([1n]);
      expect(dues).toEqual([at, at]);
    });

    it("names no due time for a batch behind one that has not landed", async () => {
      await charged(A, 1, 1000n, 10n);
      const reg = registry();
      const chain = chainFor(reg);
      const dues: bigint[] = [];
      const options = { onDue: (at: bigint) => dues.push(at) };
      await pass(reg, chain, { sent: null }, options);
      const first = reg.proposals.get(1n)!.at + reg.delay;
      // Apart from the second batch's, whichever second that one is proposed in.
      reg.proposals.get(1n)!.at -= 60n;

      // A second batch is proposed while the first waits: only the first's time is named.
      await charged(B, 1, 300n, 3n);
      expect((await pass(reg, chain, { sent: null }, options))?.proposed).toEqual([2n]);
      expect(dues).toEqual([first, first - 60n]);
    });

    it("settles a batch once its delay has passed, exactly as proposed, with no cuts", async () => {
      await charged(A, 1, 1000n, 10n);
      const reg = registry();
      const chain = chainFor(reg);
      await pass(reg, chain);
      due(reg, 1n);
      expect(await pass(reg, chain)).toEqual({ landed: 0n, proposed: [], settled: [1n], waiting: null });
      const [proposed, settled] = sentCalls(chain.stub);
      expect(settled).toEqual({ ...proposed, functionName: "settleSync", proofs: undefined, cuts: [0n] });
      expect(reg.landed).toBe(1n);
      expect(balanceIn(reg, A)).toBe(1_000_000_000n - 1010n);
      // The settle's simulate is pinned at the floor the proposal's receipt raised, not `latest`.
      const simulates = chain.stub.requests
        .filter((r) => r.method === "eth_call")
        .map((r) => r.params as [{ data: Hex }, string])
        .filter(([call]) => chain.stub.simulated.includes(call.data));
      expect(simulates.map(([, block]) => block)).toEqual(["latest", "0x3e8"]);
    });

    it("stamps one batch per pass under steady traffic, and another only while the last was full", async () => {
      await charged(A, 1, 1000n, 10n);
      await charged(B, 1, 300n, 3n);
      const reg = registry();
      // A charge arrives every time the pass stamps, as it would while it waits on receipts.
      let arrivals = 0;
      const busy: Db = {
        ...db,
        query: (async (text: string, params?: unknown[]) => {
          const result = await db.query(text, params);
          if (text.includes("UPDATE sync_holds SET batch_seq")) {
            arrivals += 1;
            const late = wallet();
            KEYS.set(late.address, late);
            await charged(late.address, 2, 100n, 1n);
          }
          return result;
        }) as Db["query"],
      };
      const chain = chainFor(reg);
      const tick = await syncSettleTick(
        { db: busy, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT },
        chain.settler,
        { sent: null },
        { maxOwners: 2 },
      );
      // Batch 1 was full (A, B), so batch 2 took what arrived; what arrived after waits for the next pass.
      expect(tick?.proposed).toEqual([1n, 2n]);
      expect(sentCalls(chain.stub)[1]!.debits).toHaveLength(1);
      expect(arrivals).toBe(2);
      expect((await db.query("SELECT 1 FROM sync_holds WHERE batch_seq IS NULL")).rows).toHaveLength(1);
    });

    it("proposes again what an earlier settler epoch proposed, even under the same key, and raises no alarm", async () => {
      await charged(A, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1");
      const batch = (await readBatch(db, 1n))!;
      const reg = registry();
      reg.proposals.set(1n, { hash: batchHash(batch), epoch: 0, at: nowSeconds() - 13n * HOURS });
      // The settler moved to another key and back to this one: two epochs on, the old proposal is void.
      reg.epoch = 2;
      const [seq, debits, credits] = batchArgs(batch);
      expect(await judge(reg, "settleSync", [seq, debits, credits, [0n]])).toEqual({
        kind: "revert",
        errorName: "SyncNotProposed",
      });
      const chain = chainFor(reg);
      const foreign: ForeignProposal[] = [];
      expect(await pass(reg, chain, { sent: null }, { onForeign: (p) => foreign.push(p) })).toEqual({
        landed: 0n,
        proposed: [1n],
        settled: [],
        waiting: null,
      });
      expect(foreign).toEqual([]);
      // The wait starts again from the new proposal.
      expect(reg.proposals.get(1n)).toMatchObject({ epoch: 2 });
      expect(reg.proposals.get(1n)!.at).toBeGreaterThan(nowSeconds() - 5n);
      expect(reg.landed).toBe(0n);
    });

    it("alarms on a batch it did not build in the current epoch, and proposes over it", async () => {
      await charged(A, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1");
      const expected = batchHash((await readBatch(db, 1n))!);
      const stolen = `0x${"66".repeat(32)}` as Hex;
      const reg = registry();
      reg.proposals.set(1n, { hash: stolen, epoch: 0, at: nowSeconds() - 13n * HOURS });
      const chain = chainFor(reg);
      const foreign: ForeignProposal[] = [];
      const tick = await pass(reg, chain, { sent: null }, { onForeign: (p) => foreign.push(p) });
      expect(foreign).toEqual([{ seq: 1n, hash: stolen, expected }]);
      expect(tick?.proposed).toEqual([1n]);
      expect(reg.proposals.get(1n)!.hash).toBe(expected);
      expect(sentCalls(chain.stub).map((call) => call.functionName)).toEqual(["proposeSync"]);
    });

    it("settles in seq order: a due batch waits for the one before it", async () => {
      await charged(A, 1, 1000n, 10n);
      await charged(B, 2, 300n, 3n);
      const reg = registry();
      const chain = chainFor(reg);
      expect((await pass(reg, chain, { sent: null }, { maxOwners: 1 }))?.proposed).toEqual([1n, 2n]);
      due(reg, 2n);
      expect((await pass(reg, chain))?.settled).toEqual([]);
      due(reg, 1n);
      expect((await pass(reg, chain))?.settled).toEqual([1n, 2n]);
      expect(sentCalls(chain.stub).map((call) => `${call.functionName} ${call.seq}`)).toEqual([
        "proposeSync 1",
        "proposeSync 2",
        "settleSync 1",
        "settleSync 2",
      ]);
      expect(sentCalls(chain.stub)[0]!.debits).toEqual([{ owner: A, amount: 1010n }]);
    });

    it("leaves a batch due by its clock and early by the chain's for the retry", async () => {
      await charged(A, 1, 1000n, 10n);
      const reg = registry();
      const chain = chainFor(reg);
      await pass(reg, chain);
      // This node's clock says due; the chain's does not yet.
      const tick = await syncSettleTick({ db, chain: chain.stub.chain, config: chain.config, syncDelay: 0n, syncConsent: CONSENT }, chain.settler, {
        sent: null,
      });
      expect(tick).toEqual({ landed: 0n, proposed: [], settled: [], waiting: 1n });
      expect(chain.stub.broadcasts).toHaveLength(1);
    });

    it("waits on a proposal in flight, builds nothing meanwhile, and proposes again one that was dropped", async () => {
      await charged(A, 1, 1000n, 10n);
      const state: SyncSettleState = { sent: null };
      const reg = registry();
      const pending = chainFor(reg, { receiptMissing: true, pendingTransactions: true });
      expect(await pass(reg, pending, state, { receiptTimeoutMs: 50 })).toEqual({
        landed: 0n,
        proposed: [],
        settled: [],
        waiting: 1n,
      });

      // A charge that arrives meanwhile waits for the next batch.
      await charged(B, 1, 300n, 3n);
      expect(await pass(reg, pending, state, { receiptTimeoutMs: 50 })).toEqual({
        landed: 0n,
        proposed: [],
        settled: [],
        waiting: 1n,
      });
      expect(pending.stub.broadcasts).toHaveLength(1);
      expect((await db.query("SELECT 1 FROM sync_holds WHERE batch_seq IS NULL")).rows).toHaveLength(1);

      // The endpoint dropped it: batch 1 goes again byte for byte, then batch 2 carries the late charge.
      const lost = chainFor(reg, { lostTransactions: true });
      expect(await pass(reg, lost, state)).toEqual({ landed: 0n, proposed: [1n, 2n], settled: [], waiting: null });
      expect(lost.stub.relayed[0]).toBe(pending.stub.relayed[0]);
      expect(sentCalls(lost.stub)[1]!.debits).toEqual([{ owner: B, amount: 303n }]);
    });

    it("moves on from a proposal mined after its wait timed out, reading the chain at its block", async () => {
      await charged(A, 1, 1000n, 10n);
      const state: SyncSettleState = { sent: null };
      const reg = registry();
      const pending = chainFor(reg, { receiptMissing: true, pendingTransactions: true });
      await pass(reg, pending, state, { receiptTimeoutMs: 50 });
      // It landed in block 1000.
      land(reg, pending.stub.relayed[0]!, new Set());

      const mined = chainFor(reg);
      expect(await pass(reg, mined, state)).toEqual({ landed: 0n, proposed: [], settled: [], waiting: null });
      expect(mined.stub.broadcasts).toHaveLength(0);
      expect(state.sent).toBeNull();
      expect(viewCalls(mined.stub, "syncSeq").length).toBeGreaterThan(1);
      const pinned = mined.stub.requests
        .filter((r) => r.method === "eth_call")
        .map((r) => (r.params as [unknown, string])[1]);
      expect(pinned.slice(1).every((block) => block === "0x3e8")).toBe(true);
    });

    it("throws on a proposal mined without its event, and the next pass's simulate decides", async () => {
      await charged(A, 1, 1000n, 10n);
      const state: SyncSettleState = { sent: null };
      const reg = registry();
      const reverted = chainFor(reg, { receiptStatus: "reverted" });
      await expect(pass(reg, reverted, state)).rejects.toThrow(/mined without SyncProposed/);
      expect(state.sent).toBeNull();

      const fixed = chainFor(reg);
      expect((await pass(reg, fixed, state))?.proposed).toEqual([1n]);
      expect(fixed.stub.relayed[0]).toBe(reverted.stub.relayed[0]);
    });

    it("refuses to stamp under an older registry's settled rows of the same seq, charging nothing twice", async () => {
      await settledIn(A, 1n);
      await charged(B, 1, 300n, 3n);
      const reg = registry();
      const chain = chainFor(reg);
      await expect(pass(reg, chain)).rejects.toThrow(/behind the ledger/);
      expect(chain.stub.broadcasts).toHaveLength(0);
      expect((await db.query("SELECT batch_seq FROM sync_holds WHERE state = 1")).rows).toEqual([{ batch_seq: null }]);
    });

    it("stamps nothing under a stale syncSeq read, and batches the charge once the read catches up", async () => {
      await settledIn(A, 1n);
      await charged(B, 1, 300n, 3n);
      const reg = registry({ landed: 1n });
      let reads = 0;
      const lagging = chainFor(reg, {
        views: { syncSeq: () => (reads++ === 0 ? 0n : reg.landed) },
      });
      await expect(pass(reg, lagging)).rejects.toThrow(/behind the ledger/);
      expect(lagging.stub.broadcasts).toHaveLength(0);
      expect((await db.query("SELECT batch_seq FROM sync_holds WHERE state = 1")).rows).toEqual([{ batch_seq: null }]);

      expect(await pass(reg, lagging)).toEqual({ landed: 1n, proposed: [2n], settled: [], waiting: null });
      expect(sentCalls(lagging.stub)[0]).toMatchObject({ seq: 2n, debits: [{ owner: B, amount: 303n }] });
    });

    it("moves on when the index settles a stamped batch under the pass", async () => {
      await charged(A, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1");
      const reg = registry();
      // `SyncSettled(1)` is indexed right after the pass listed batch 1.
      let indexed = false;
      const racing: Db = {
        ...db,
        query: (async (text: string, params?: unknown[]) => {
          const result = await db.query(text, params);
          if (!indexed && text.includes("DISTINCT batch_seq")) {
            indexed = true;
            await db.query("UPDATE sync_holds SET state = 2 WHERE batch_seq = 1");
            reg.landed = 1n;
          }
          return result;
        }) as Db["query"],
      };
      const chain = chainFor(reg);
      const tick = await syncSettleTick({ db: racing, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT }, chain.settler, {
        sent: null,
      });
      expect(tick).toEqual({ landed: 0n, proposed: [], settled: [], waiting: null });
      expect(chain.stub.simulated).toHaveLength(0);
      expect(chain.stub.broadcasts).toHaveLength(0);
    });

    it("keeps a charge reserved through its proposal and the delay, until its batch settles", async () => {
      const { stub, config } = build();
      const { id } = (await hold()).json();
      await charge(id);
      const before = await available(config, stub);
      expect(before).toBe(20_000n - 1818n);

      const reg = registry({ balances: { [CALLER.address]: 20_000n } });
      const chain = chainFor(reg);
      await pass(reg, chain);
      // Proposed, and nothing moved: still reserved.
      expect(await available(config, stub)).toBe(before);
      due(reg, 1n);
      expect((await pass(reg, chain))?.settled).toEqual([1n]);

      // The batch lands: the debit leaves the balance and syncSeq moves, at one block.
      chainState.balance = reg.balances[CALLER.address]!;
      chainState.landed = reg.landed;
      expect(chainState.balance).toBe(20_000n - 1818n);
      expect(await available(config, stub)).toBe(before);

      await reduceRange(db, [{ ...logOf("SyncSettled", { seq: 1n, fee: 18n }, 0), blockNumber: 5n, logIndex: 0 } as never], 5n, `0x${"ef".repeat(32)}`);
      expect((await db.query("SELECT state FROM sync_holds")).rows).toEqual([{ state: 2 }]);
      expect(await available(config, stub)).toBe(before);
    });

    it("still reserves a batch the index settles between the ledger read and the reservation read", async () => {
      const { stub, config } = build();
      await charged(CALLER.address, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1");
      // The ledger is read with syncSeq 0; `SyncSettled(1)` is indexed before the rows are summed.
      let indexed = false;
      const racing: Db = {
        ...db,
        query: (async (text: string, params?: unknown[]) => {
          if (!indexed && text.includes("FROM sync_holds")) {
            indexed = true;
            await db.query("UPDATE sync_holds SET state = 2 WHERE batch_seq = 1");
          }
          return db.query(text, params);
        }) as Db["query"],
      };
      const funds = await fundsOf(stub.chain, racing, config.addresses.jobRegistry, CALLER.address, 100, nowSeconds());
      expect(indexed).toBe(true);
      expect(funds).toMatchObject({ balance: 20_000n, reserved: 1010n, available: 20_000n - 1010n });
    });
  });

  describe("proofs in a batch", () => {
    it("carries one proof per wallet, in the order of its debits, a direct one with no keySig", async () => {
      await charged(S.address, 1, 1000n, 10n);
      await charged(T.address, 1, 300n, 3n);
      const reg = registry();
      const chain = chainFor(reg);
      await pass(reg, chain);
      const [call] = sentCalls(chain.stub);
      expect(call!.debits.map((debit) => debit.owner)).toEqual(
        [S.address, T.address].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)),
      );
      for (const [index, debit] of call!.debits.entries()) {
        const proof = call!.proofs![index]!;
        expect(proof.keySig).toBe("0x");
        expect(
          await recoverTypedDataAddress({
            ...syncCallTypedData(ADDRESSES.chainId, ADDRESSES.jobRegistry, { owner: debit.owner, ...proof }),
            signature: proof.sig,
          }),
        ).toBe(debit.owner);
      }
    });

    it("proposes a session owner's keySig and 0x for a direct owner, and the chain takes both", async () => {
      const session = await charged(S.address, 1, 1000n, 10n, { session: SESSION });
      const direct = await charged(T.address, 2, 300n, 3n);
      const reg = registry();
      const chain = chainFor(reg);
      expect((await pass(reg, chain))?.proposed).toEqual([1n]);
      const [call] = sentCalls(chain.stub);
      const proofOf = (owner: Address) => call!.proofs![call!.debits.findIndex((debit) => debit.owner === owner)]!;
      expect(proofOf(S.address)).toMatchObject({ sig: session.sig, keySig: session.keySig, expiry: session.expiry });
      expect(proofOf(T.address)).toMatchObject({ sig: direct.sig, keySig: "0x" });
      due(reg, 1n);
      expect((await pass(reg, chain))?.settled).toEqual([1n]);
      expect(balanceIn(reg, S.address)).toBe(1_000_000_000n - 1010n);
    });

    it("proves an old charge with the wallet's latest signature, from a row outside the batch", async () => {
      await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + 300n });
      const fresh = await charged(S.address, 1, 0n, 0n, { state: 0 });
      const reg = registry();
      const chain = chainFor(reg);
      expect((await pass(reg, chain))?.proposed).toEqual([1n]);
      const [call] = sentCalls(chain.stub);
      expect(call!.debits).toEqual([{ owner: S.address, amount: 1010n }]);
      expect(call!.proofs![0]).toMatchObject({ expiry: fresh.expiry, nonce: fresh.nonce, sig: fresh.sig });
    });

    it("writes off a wallet with no usable signature: state 3, fees then its provider bear it, a stable hash, a report", async () => {
      await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + 300n });
      await charged(T.address, 2, 300n, 3n);
      const reg = registry();
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      const options = { onWriteOff: (writeOff: WriteOff) => writeOffs.push(writeOff) };
      expect((await pass(reg, chain, { sent: null }, options))?.proposed).toEqual([1n]);

      // Gap 1010, fees 13: 997 cut from provider 1, which served S; T's line and credit stand.
      expect(writeOffs).toEqual([
        {
          seq: 1n,
          cause: "no_proof",
          short: [{ owner: bytes(S.address), owed: 1010n, debited: 0n }],
          gap: 1010n,
          feesAbsorbed: 13n,
          cuts: [{ providerId: 1n, cut: 997n }],
        },
      ]);
      const [call] = sentCalls(chain.stub);
      expect(call).toMatchObject({
        debits: [{ owner: T.address, amount: 303n }],
        credits: [
          { providerId: 1, amount: 3n },
          { providerId: 2, amount: 300n },
        ],
      });
      expect(call!.proofs).toHaveLength(1);
      expect(total(call!.credits)).toBe(total(call!.debits));
      const states = await db.query<{ owner: Buffer; state: number }>("SELECT owner, state FROM sync_holds");
      expect(new Map(states.rows.map((row) => [`0x${row.owner.toString("hex")}`, row.state]))).toEqual(
        new Map([
          [S.address.toLowerCase(), 3],
          [T.address.toLowerCase(), 1],
        ]),
      );

      // Stored, so every read builds the proposed hash: nothing is proposed again, nothing reported again, no alarm.
      const hash = batchHash((await readBatch(db, 1n))!);
      expect(batchHash((await readBatch(db, 1n))!)).toBe(hash);
      expect(reg.proposals.get(1n)!.hash).toBe(hash);
      expect((await pass(reg, chain, { sent: null }, options))?.proposed).toEqual([]);
      expect(writeOffs).toHaveLength(1);
      const alarm = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await reduceRange(
        db,
        [{ ...logOf("SyncProposed", { seq: 1n, hash, debited: 303n }, 0), blockNumber: 5n, logIndex: 0 } as never],
        5n,
        `0x${"ef".repeat(32)}`,
      );
      expect(alarm).not.toHaveBeenCalled();
      alarm.mockRestore();

      due(reg, 1n);
      expect((await pass(reg, chain, { sent: null }, options))?.settled).toEqual([1n]);
      expect(sentCalls(chain.stub).at(-1)).toMatchObject({ functionName: "settleSync", cuts: [0n, 0n] });
      expect(balanceIn(reg, T.address)).toBe(1_000_000_000n - 303n);
      expect(balanceIn(reg, S.address)).toBe(1_000_000_000n);

      // Landing touches only the debited rows; the written-off one lists as such and reserves nothing.
      await reduceRange(db, [{ ...logOf("SyncSettled", { seq: 1n, fee: 0n }, 0), blockNumber: 6n, logIndex: 0 } as never], 6n, `0x${"ef".repeat(32)}`);
      const after = await db.query<{ state: number }>("SELECT state FROM sync_holds ORDER BY state");
      expect(after.rows.map((row) => row.state)).toEqual([2, 3]);
      build();
      const listed = await app!.inject({
        method: "GET",
        url: "/v1/sync/calls",
        headers: await signIn(S, { chainId: ADDRESSES.chainId }),
      });
      expect(listed.json().calls.map((row: { state: string }) => row.state)).toEqual(["written_off"]);
      const funds = await fundsOf(chainFor(reg).stub.chain, db, ADDRESSES.jobRegistry, S.address, 100, nowSeconds());
      expect(funds.reserved).toBe(0n);
    });

    it("proposes and settles a batch whose every wallet is written off, and the next batch follows it", async () => {
      await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + 300n });
      const reg = registry({ delay: 0n });
      const chain = chainFor(reg);
      expect((await pass(reg, chain))?.proposed).toEqual([1n]);
      expect(sentCalls(chain.stub)[0]).toMatchObject({ functionName: "proposeSync", seq: 1n, debits: [], credits: [], proofs: [] });
      expect((await pass(reg, chain))?.settled).toEqual([1n]);
      expect(reg.landed).toBe(1n);
      await charged(T.address, 2, 300n, 3n);
      expect((await pass(reg, chain))?.proposed).toEqual([2n]);
      expect(sentCalls(chain.stub).at(-1)).toMatchObject({ seq: 2n, debits: [{ owner: T.address, amount: 303n }] });
    });

    it("waits when the chain's clock is behind the signer's, writing nothing off", async () => {
      await charged(S.address, 1, 1000n, 10n);
      const reg = registry({ now: () => nowSeconds() - 2n * HOURS });
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      expect(await pass(reg, chain, { sent: null }, { onWriteOff: (entry) => writeOffs.push(entry) })).toEqual({
        landed: 0n,
        proposed: [],
        settled: [],
        waiting: 1n,
      });
      expect(chain.stub.broadcasts).toHaveLength(0);
      expect(writeOffs).toEqual([]);
      expect((await db.query("SELECT state FROM sync_holds")).rows).toEqual([{ state: 1 }]);
      // Once the chain catches up, it proposes with that signature, though a
      // fresh one signed further ahead than the chain's bound arrived meanwhile.
      const [first] = (await db.query<{ expiry: bigint }>("SELECT expiry FROM sync_holds")).rows;
      await charged(S.address, 1, 0n, 0n, { state: 0, expiry: nowSeconds() + CONSENT + 2n * HOURS });
      reg.now = nowSeconds;
      expect((await pass(reg, chain))?.proposed).toEqual([1n]);
      expect(sentCalls(chain.stub)[0]!.proofs![0]!.expiry).toBe(first!.expiry);
    });

    it("proves with the latest signature the chain's clock takes, past any signed too far ahead", async () => {
      const inWindow = await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + CONSENT - HOURS });
      await charged(S.address, 1, 0n, 0n, { state: 0, expiry: nowSeconds() + CONSENT + HOURS });
      await charged(S.address, 1, 0n, 0n, { state: 0, expiry: nowSeconds() + HOURS });
      const reg = registry();
      const chain = chainFor(reg);
      expect((await pass(reg, chain))?.proposed).toEqual([1n]);
      expect(sentCalls(chain.stub)[0]!.proofs![0]).toMatchObject({ expiry: inWindow.expiry, sig: inWindow.sig });
    });

    it("proposes again after a setSettler rotation with fresh proofs, under the same hash", async () => {
      await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + CONSENT - 2n * HOURS });
      const reg = registry();
      const chain = chainFor(reg);
      await pass(reg, chain);
      const first = reg.proposals.get(1n)!;
      // A later call signs afresh, then the settler is rotated: the proposal is void.
      const fresh = await charged(S.address, 1, 0n, 0n, { state: 0 });
      reg.epoch = 1;
      const foreign: ForeignProposal[] = [];
      expect((await pass(reg, chain, { sent: null }, { onForeign: (p) => foreign.push(p) }))?.proposed).toEqual([1n]);
      expect(foreign).toEqual([]);
      const [, again] = sentCalls(chain.stub);
      expect(again!.proofs![0]).toMatchObject({ expiry: fresh.expiry, sig: fresh.sig });
      expect(reg.proposals.get(1n)).toMatchObject({ hash: first.hash, epoch: 1 });
    });
  });

  describe("the settlement keeper's retry", () => {
    const realSetTimeout = globalThis.setTimeout;
    const sleep = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));
    async function until(condition: () => boolean): Promise<void> {
      for (let waited = 0; !condition(); waited += 5) {
        if (waited > 5000) throw new Error("timed out waiting for a keeper pass");
        await sleep(5);
      }
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("wakes when the batch it proposed becomes due and settles it, without waiting for the interval", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      await charged(A, 1, 1000n, 10n);
      // No delay: the batch is due as soon as it is proposed, and still takes a pass of its own.
      const reg = registry({ delay: 0n });
      const chain = chainFor(reg);
      const errors: unknown[] = [];
      const keeper = startSyncSettleKeeper(
        { db, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT },
        (e) => errors.push(e),
        () => undefined,
        () => undefined,
      );
      try {
        expect((await keeper.tick())?.proposed).toEqual([1n]);
        expect(reg.landed).toBe(0n);

        await vi.advanceTimersByTimeAsync(SYNC_DUE_SLACK_MS - 1);
        await sleep(50);
        expect(reg.landed).toBe(0n);
        await vi.advanceTimersByTimeAsync(1);
        await until(() => reg.landed === 1n);
        expect(errors).toEqual([]);
      } finally {
        keeper.stop();
      }
    });

    it("runs one more pass when the wake fires while a pass that read the batch as early is still running", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      await charged(A, 1, 1000n, 10n);
      const reg = registry({ delay: 2n });
      const chain = chainFor(reg);
      // Holds a pass open at its stamp, which comes after it has judged every batch.
      let hold: Promise<void> | null = null;
      let reached = false;
      const held: Db = {
        ...db,
        query: (async (text: string, params?: unknown[]) => {
          if (hold !== null && text.includes("UPDATE sync_holds SET batch_seq")) {
            reached = true;
            await hold;
          }
          return db.query(text, params);
        }) as Db["query"],
      };
      const errors: unknown[] = [];
      const keeper = startSyncSettleKeeper(
        { db: held, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT },
        (e) => errors.push(e),
        () => undefined,
        () => undefined,
      );
      try {
        expect((await keeper.tick())?.proposed).toEqual([1n]);

        // The next pass reads the batch before it is due, then is held.
        let release!: () => void;
        hold = new Promise((resolve) => (release = resolve));
        const second = keeper.tick();
        await until(() => reached);
        // The wake fires into the held pass, and the batch comes due.
        await vi.advanceTimersByTimeAsync(Number(reg.delay) * 1000 + SYNC_DUE_SLACK_MS);
        await sleep(Number(reg.delay) * 1000 + 200);
        expect(reg.landed).toBe(0n);
        hold = null;
        release();
        expect(await second).toMatchObject({ proposed: [], settled: [] });

        await until(() => reg.landed === 1n);
        expect(errors).toEqual([]);
      } finally {
        keeper.stop();
      }
    });

    it("stop clears the wake for a batch not yet due", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      await charged(A, 1, 1000n, 10n);
      const reg = registry({ delay: 0n });
      const chain = chainFor(reg);
      const keeper = startSyncSettleKeeper(
        { db, chain: chain.stub.chain, config: chain.config, syncDelay: reg.delay, syncConsent: CONSENT },
        () => undefined,
        () => undefined,
        () => undefined,
      );
      expect((await keeper.tick())?.proposed).toEqual([1n]);
      keeper.stop();
      await vi.advanceTimersByTimeAsync(SYNC_DUE_SLACK_MS * 10);
      await sleep(50);
      expect(reg.landed).toBe(0n);
      expect(chain.stub.broadcasts).toHaveLength(1);
    });

    it("retries a failed pass after 60 s, doubling, and a clean pass resets it; stop clears it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      let failing = true;
      const config = testConfig({ sync: { holdSecs: 1800, settleIntervalSecs: 18_000 } });
      const stub = stubChain(config, {
        ...stubOptions(),
        views: {
          ...stubOptions().views,
          syncSeq: () => {
            if (failing) throw new Error("the endpoint is down");
            return chainState.landed;
          },
        },
      });
      // One `syncSeq` read opens every pass.
      const passes = () => viewCalls(stub, "syncSeq").length;
      const errors: unknown[] = [];
      // An interval past every retry below, so only the retries run.
      const keeper = startSyncSettleKeeper(
        { db, chain: stub.chain, config, syncDelay: 12n * HOURS, syncConsent: CONSENT },
        (e) => errors.push(e),
        () => undefined,
        () => undefined,
      );
      const advance = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        await sleep(20);
      };
      try {
        expect(await keeper.tick()).toBeNull();
        expect(errors).toHaveLength(1);

        await advance(SYNC_RETRY_MS - 1);
        expect(passes()).toBe(1);
        await advance(1);
        await until(() => errors.length === 2);

        // Doubled.
        await advance(2 * SYNC_RETRY_MS - 1);
        expect(passes()).toBe(2);
        await advance(1);
        await until(() => errors.length === 3);

        // The next retry, 240 s on, ends clean: nothing more until the interval.
        failing = false;
        await advance(4 * SYNC_RETRY_MS);
        await until(() => passes() === 4);
        await sleep(100);
        expect(errors).toHaveLength(3);
        await advance(SYNC_RETRY_MAX_MS);
        expect(passes()).toBe(4);

        // Reset: the next failure is retried 60 s on again, and stop clears the retry.
        failing = true;
        await keeper.tick();
        expect(errors).toHaveLength(4);
        await advance(SYNC_RETRY_MS);
        await until(() => errors.length === 5);
        keeper.stop();
        await advance(SYNC_RETRY_MAX_MS * 2);
        expect(passes()).toBe(6);
      } finally {
        keeper.stop();
      }
    });
  });

  describe("a short wallet in a batch", () => {
    /**
     * A's charges to providers 1 and 2, B's to provider 3: A owes 1515 (1000 + 500
     * charged, 15 fee), B owes 303, and the batch's fees are 18.
     */
    async function day(): Promise<void> {
      await charged(A, 1, 1000n, 10n);
      await charged(A, 2, 500n, 5n);
      await charged(B, 3, 300n, 3n);
    }

    /** A registry with no delay, so one pass proposes and settles. */
    const shortRegistry = (balances: Record<string, bigint>) =>
      registry({ delay: 0n, balances: { [B]: 10_000n, ...balances } });

    /** Two passes: the first proposes, the second settles. The second's result. */
    async function settle(reg: Registry, chain: KeeperChain, writeOffs: WriteOff[] = []) {
      const options = { onWriteOff: (writeOff: WriteOff) => writeOffs.push(writeOff) };
      await pass(reg, chain, { sent: null }, options);
      return pass(reg, chain, { sent: null }, options);
    }

    const settleCall = (stub: ReturnType<typeof stubChain>, seq = 1n) =>
      sentCalls(stub).find((call) => call.functionName === "settleSync" && call.seq === seq)!;

    it("lets the fees absorb a gap smaller than them: no cuts, and the shortfall reported from the chain's logs", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1500n });
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      expect(await settle(reg, chain, writeOffs)).toEqual({ landed: 0n, proposed: [], settled: [1n], waiting: null });

      const call = settleCall(chain.stub);
      expect(call.debits).toEqual([
        { owner: A, amount: 1515n },
        { owner: B, amount: 303n },
      ]);
      expect(call.cuts).toEqual([0n, 0n, 0n]);
      // One settle simulate: the zero-cut batch passes.
      expect(chain.stub.simulated).toHaveLength(2);
      expect(writeOffs).toEqual([
        { seq: 1n, cause: "short", short: [{ owner: bytes(A), owed: 1515n, debited: 1500n }], gap: 15n, feesAbsorbed: 15n, cuts: [] },
      ]);
      expect(balanceIn(reg, A)).toBe(0n);
    });

    it("cuts a gap past the fees from the short wallet's providers only, in proportion, to the atomic unit", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1000n });
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      await settle(reg, chain, writeOffs);

      // Gap 515, fees 18: 497 to cut over A's 1000 (provider 1) and 500 (provider 2).
      // floor(497 000 / 1500) = 331 r 500, floor(248 500 / 1500) = 165 r 1000; the
      // one unit left goes to the larger remainder, provider 2.
      const call = settleCall(chain.stub);
      expect(call.credits).toEqual([
        { providerId: 1, amount: 1000n },
        { providerId: 2, amount: 500n },
        { providerId: 3, amount: 300n },
      ]);
      expect(call.cuts).toEqual([331n, 166n, 0n]);
      expect(writeOffs[0]).toMatchObject({
        gap: 515n,
        feesAbsorbed: 18n,
        cuts: [
          { providerId: 1n, cut: 331n },
          { providerId: 2n, cut: 166n },
        ],
      });
    });

    it("debits a wallet at zero balance nothing, and cuts its providers by the rest", async () => {
      await day();
      const reg = shortRegistry({ [A]: 0n });
      const chain = chainFor(reg);
      await settle(reg, chain);
      // Gap 1515, fees 18: 1497 = 998 + 499 exactly.
      expect(settleCall(chain.stub).cuts).toEqual([998n, 499n, 0n]);
    });

    it("pools two short wallets: one gap, one cut over the providers that served either", async () => {
      await day();
      await charged(C, 2, 200n, 2n);
      const reg = shortRegistry({ [A]: 1500n, [C]: 100n });
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      await settle(reg, chain, writeOffs);
      // Gap 15 + 102 = 117, fees 20: 97 over provider 1 (1000, A) and provider 2 (500 A + 200 C).
      // floor(97 000 / 1700) = 57 r 100, floor(67 900 / 1700) = 39 r 1600; the unit left to provider 2.
      expect(settleCall(chain.stub).cuts).toEqual([57n, 40n, 0n]);
      expect(writeOffs[0]!.short.map((entry) => entry.debited)).toEqual([1500n, 100n]);
    });

    it("cuts every credit for what is left once a write-off spent the fees and the short wallet's providers are cut whole", async () => {
      // S is written off at propose (gap 1010 > fees 15: provider 1 cut 995, to 5).
      // A, at zero, is then short 505 with no fees left: provider 2 is cut its
      // whole 500, and the 5 left come out of what remains of every credit.
      await charged(S.address, 1, 1000n, 10n, { expiry: nowSeconds() + 300n });
      await charged(A, 2, 500n, 5n);
      const reg = shortRegistry({ [A]: 0n });
      const chain = chainFor(reg);
      const writeOffs: WriteOff[] = [];
      expect((await settle(reg, chain, writeOffs))?.settled).toEqual([1n]);
      const call = settleCall(chain.stub);
      expect(call.debits).toEqual([{ owner: A, amount: 505n }]);
      expect(call.credits).toEqual([
        { providerId: 1, amount: 5n },
        { providerId: 2, amount: 500n },
      ]);
      expect(call.cuts).toEqual([5n, 500n]);
      expect(writeOffs.map((entry) => entry.cause)).toEqual(["no_proof", "short"]);
      expect(writeOffs[1]).toMatchObject({ gap: 505n, feesAbsorbed: 0n });
      expect(reg.landed).toBe(1n);
    });

    it("reports the shortfall of a settle mined after its receipt wait timed out, once", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1500n });
      const writeOffs: WriteOff[] = [];
      const options = { onWriteOff: (writeOff: WriteOff) => writeOffs.push(writeOff), receiptTimeoutMs: 50 };
      const state: SyncSettleState = { sent: null };
      await pass(reg, chainFor(reg), state, options);
      const pending = chainFor(reg, { receiptMissing: true, pendingTransactions: true });
      expect(await pass(reg, pending, state, options)).toEqual({ landed: 0n, proposed: [], settled: [], waiting: 1n });
      expect(settleCall(pending.stub)).toBeDefined();
      expect(writeOffs).toEqual([]);

      // The next pass finds it mined; its receipt carries what the chain took.
      const applied = new Set<Hex>();
      const mined = chainFor(reg, { receiptLogs: () => land(reg, pending.stub.relayed.at(-1)!, applied) });
      expect(await pass(reg, mined, state, options)).toEqual({ landed: 0n, proposed: [], settled: [], waiting: null });
      expect(mined.stub.broadcasts).toHaveLength(0);
      expect(reg.landed).toBe(1n);
      expect(writeOffs).toEqual([
        { seq: 1n, cause: "short", short: [{ owner: bytes(A), owed: 1515n, debited: 1500n }], gap: 15n, feesAbsorbed: 15n, cuts: [] },
      ]);
      expect(await pass(reg, mined, state, options)).toEqual({ landed: 1n, proposed: [], settled: [], waiting: null });
      expect(writeOffs).toHaveLength(1);
    });

    it("reports no write-off for a batch whose send failed", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1000n });
      // The proposal goes out; the settle's send is refused.
      let sends = 0;
      const chain = chainFor(reg, {
        sendError: () => (sends++ === 0 ? undefined : refusedBroadcast("insufficient funds for gas * price + value")),
      });
      const writeOffs: WriteOff[] = [];
      await expect(settle(reg, chain, writeOffs)).rejects.toThrow();
      expect(chain.stub.simulated).toHaveLength(3);
      expect(sentCalls(chain.stub).map((call) => call.functionName)).toEqual(["proposeSync"]);
      expect(writeOffs).toEqual([]);
    });

    it("ends the pass when a balance moves again before the send, and the next pass settles", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1000n });
      let settles = 0;
      // The second settle simulate — the one with cuts — meets A at 900.
      const chain = chainFor(reg, {}, (functionName) => {
        if (functionName === "settleSync" && (settles += 1) === 2) reg.balances[A] = 900n;
      });
      await expect(settle(reg, chain)).rejects.toThrow();
      expect(sentCalls(chain.stub).map((call) => call.functionName)).toEqual(["proposeSync"]);

      expect((await pass(reg, chain))?.settled).toEqual([1n]);
      expect(settleCall(chain.stub).cuts).toEqual([398n, 199n, 0n]);
    });

    it("recovers from a settle that reverts on chain because the balance moved after its read", async () => {
      await day();
      const reg = shortRegistry({ [A]: 1000n });
      await pass(reg, chainFor(reg));
      // Simulated against A at 1000; A rises to 1100 before inclusion, so the cuts exceed the shortfall (BadCuts).
      const rose = chainFor(reg, { receiptStatus: "reverted" });
      await expect(pass(reg, rose)).rejects.toThrow(/mined without SyncSettled/);
      expect(settleCall(rose.stub).cuts).toEqual([331n, 166n, 0n]);
      reg.balances[A] = 1100n;
      expect(await judge(reg, "settleSync", [1n, settleCall(rose.stub).debits, settleCall(rose.stub).credits, [331n, 166n, 0n]])).toEqual({
        kind: "revert",
        errorName: "BadCuts",
      });
      // Simulated against 1100; A falls to 1050 before inclusion, so credits exceed debits.
      const fell = chainFor(reg, { receiptStatus: "reverted" });
      await expect(pass(reg, fell)).rejects.toThrow(/mined without SyncSettled/);
      expect(settleCall(fell.stub).cuts).toEqual([265n, 132n, 0n]);
      reg.balances[A] = 1050n;
      expect(await judge(reg, "settleSync", [1n, settleCall(fell.stub).debits, settleCall(fell.stub).credits, [265n, 132n, 0n]])).toEqual({
        kind: "revert",
        errorName: "CreditsExceedDebits",
      });
      // The next pass reads the balances again at one block and settles.
      const chain = chainFor(reg);
      expect((await pass(reg, chain))?.settled).toEqual([1n]);
      // Gap 465, fees 18: 447 = 298 + 149.
      expect(settleCall(chain.stub).cuts).toEqual([298n, 149n, 0n]);
      expect(reg.landed).toBe(1n);
    });

    it("never stalls: the short batch lands and the next batch carries the later charges", async () => {
      await day();
      const reg = shortRegistry({ [A]: 0n });
      const chain = chainFor(reg);
      expect((await settle(reg, chain))?.settled).toEqual([1n]);
      await charged(B, 3, 100n, 1n);
      expect(await settle(reg, chain)).toEqual({ landed: 1n, proposed: [], settled: [2n], waiting: null });
      expect(settleCall(chain.stub, 2n)).toMatchObject({
        debits: [{ owner: B, amount: 101n }],
        credits: [{ providerId: 3, amount: 100n }],
        cuts: [0n],
      });
    });
  });

  describe("the index's SyncProposed", () => {
    const proposedLog = (seq: bigint, hash: Hex, block: bigint) => ({
      ...logOf("SyncProposed", { seq, hash, debited: 1010n }, 0),
      blockNumber: block,
      logIndex: 0,
    });
    const apply = (seq: bigint, hash: Hex, block: bigint) =>
      reduceRange(db, [proposedLog(seq, hash, block) as never], block, `0x${"ef".repeat(32)}`);

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("alarms on a batch this node did not build, names the fix, and stays quiet once the seq has settled", async () => {
      await charged(A, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1");
      const mine = batchHash((await readBatch(db, 1n))!);
      const alarm = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await apply(1n, mine, 5n);
      expect(alarm).not.toHaveBeenCalled();

      const stolen = `0x${"66".repeat(32)}` as Hex;
      await apply(1n, stolen, 6n);
      await apply(9n, stolen, 7n);
      expect(alarm).toHaveBeenCalledTimes(2);
      expect(String(alarm.mock.calls[0]![0])).toMatch(
        new RegExp(`sync batch 1 was proposed on chain with hash ${stolen} .* batch hash ${mine}: .*setSettler`),
      );
      expect(String(alarm.mock.calls[1]![0])).toMatch(/sync batch 9 .* no batch for that seq/);
      expect(String(alarm.mock.calls[1]![0])).toMatch(/Replace the settler with setSettler/);

      // A replay of the range after batch 1 settled.
      await db.query("UPDATE sync_holds SET state = 2");
      await apply(1n, stolen, 8n);
      expect(alarm).toHaveBeenCalledTimes(2);
      expect((await db.query("SELECT state FROM sync_holds")).rows).toEqual([{ state: 2 }]);
    });

    it("stays quiet on a replay of a wholly written-off batch once a later one has settled", async () => {
      await charged(A, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 1, state = 3");
      await charged(B, 1, 1000n, 10n);
      await db.query("UPDATE sync_holds SET batch_seq = 2, state = 2 WHERE batch_seq IS NULL");
      const alarm = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await apply(1n, `0x${"66".repeat(32)}`, 9n);
      expect(alarm).not.toHaveBeenCalled();
    });
  });

  describe("the job quote", () => {
    it("sees the sync reservation in available", async () => {
      const { stub, config } = build();
      expect(await available(config, stub)).toBe(20_000n);
      await hold();
      // `fundsOf` is the one read the job quote, the batch planner and the balance read share.
      expect(await available(config, stub)).toBe(20_000n - LOCK);
      const balance = await app!.inject({
        method: "GET",
        url: "/v1/balance",
        headers: await signIn(CALLER, { chainId: ADDRESSES.chainId }),
      });
      expect(balance.json()).toMatchObject({ balance: "0.02", reserved: "0.00606", available: "0.01394" });
    });
  });
});
