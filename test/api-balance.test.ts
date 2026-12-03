import type { FastifyInstance } from "fastify";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { jobRegistryAbi } from "../src/abi/jobRegistry.js";
import { buildApp } from "../src/api/app.js";
import { MAX_OWNER_SIG_BYTES } from "../src/api/schemas/common.js";
import type { Config } from "../src/config.js";
import type { Db } from "../src/db/db.js";
import type { Indexer, IndexerStatus } from "../src/index/indexer.js";
import { SIGNER, signIn } from "./support/siwx.js";
import {
  ADDRESSES,
  stubChain,
  testConfig,
  unreachableEndpoint,
  type Simulate,
  type StubChain,
  type StubOptions,
} from "./support/stub-chain.js";

/**
 * `GET /v1/balance` and `POST /v1/deposits` — the prepaid balance.
 *
 * Driven against the canned endpoint and an in-memory store, so every assertion
 * is about what the node read and what it would have sent: "nothing was
 * relayed" is the absence of an `eth_sendRawTransaction`, and the calldata is
 * decoded back out of the signed transaction.
 */

const OWNER = SIGNER.address;
const SIG = `0x${"ab".repeat(65)}` as Hex;
/** A contract wallet's signature: longer than a key's, inside the bound. */
const LONG_SIG = `0x${"cd".repeat(736)}` as Hex;
const NONCE = `0x${"5e".repeat(32)}` as Hex;

/** A held order of {@link OWNER}'s: cap 6000, so it locks 6000 + 60 (100 bps) + 10 000 gas fee. */
const HELD_LOCK = 6000n + 60n + 10_000n;

const stubIndexer = (): Indexer => ({
  coldStart: async () => undefined,
  poll: async () => undefined,
  status: async (): Promise<IndexerStatus> => ({ cursor: 9n, head: 9n, ready: true, forked: null }),
  start: async () => undefined,
  stop: async () => undefined,
});

/** The open-orders sum `openObligations` reads. */
function stubDb(held: number): Db {
  const query = (async (text: string, params?: readonly unknown[]) => {
    if (text.includes("FROM jobs") && text.includes("order_sig IS NOT NULL")) {
      const owner = params?.[0] as Buffer;
      const mine = owner.equals(Buffer.from(OWNER.slice(2), "hex"));
      return {
        rows: mine
          ? Array.from({ length: held }, () => ({
              rate_in: "2000000",
              rate_out: "8000000",
              units_in: "1000",
              units_out: "500",
              gas_fee: "10000",
            }))
          : [],
      };
    }
    // The sync calls' reservation: none in this suite.
    if (text.includes("FROM sync_holds")) return { rows: [] };
    throw new Error(`stubDb: unexpected query ${text}`);
  }) as unknown as Db["query"];
  return {
    query,
    tx: (fn) => fn({ query }),
    migrate: () => Promise.reject(new Error("stubDb: no migration expected")),
    close: async () => undefined,
  };
}

interface Built {
  app: FastifyInstance;
  stub: StubChain;
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(
  options: {
    balance?: bigint;
    held?: number;
    used?: () => boolean;
    simulate?: () => Simulate;
    chain?: Partial<StubOptions>;
    config?: Partial<Config>;
  } = {},
): Built {
  const config = testConfig(options.config);
  const stub = stubChain(config, {
    tokenBalance: { [OWNER.toLowerCase()]: options.balance ?? 50_000n },
    views: {
      feeBps: 100,
      gasFee: 10_000n,
      depositFee: 2_000n,
      authorizationState: () => options.used?.() ?? false,
    },
    simulate: options.simulate,
    ...options.chain,
  });
  app = buildApp({ db: stubDb(options.held ?? 0), indexer: stubIndexer(), config, chain: stub.chain });
  return { app, stub };
}

const auth = await signIn(SIGNER, { chainId: ADDRESSES.chainId });

const depositBody = (overrides: Record<string, unknown> = {}) => ({
  owner: OWNER,
  value: "0.05",
  valid_before: Math.floor(Date.now() / 1000) + 3600,
  nonce: NONCE,
  auth_sig: SIG,
  ...overrides,
});

const decoded = (data: Hex) => decodeFunctionData({ abi: jobRegistryAbi, data });

describe("GET /v1/balance", () => {
  it("answers the chain's balance, the open orders' reservation and what is left", async () => {
    const { app, stub } = build({ balance: 50_000n, held: 2 });
    const res = await app.inject({ method: "GET", url: "/v1/balance", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      owner: OWNER,
      balance: "0.05",
      reserved: "0.03212",
      available: "0.01788",
      deposit_fee: "0.002",
      exit_at: null,
    });
    // The balance is the registry's, never the token's.
    const reads = stub.requests.filter((r) => r.method === "eth_call");
    const balanceRead = reads.find((r) => {
      const [call] = r.params as [{ to: Hex; data: Hex }];
      return call.data.startsWith("0x70a08231");
    });
    expect((balanceRead?.params as [{ to: Hex }])[0].to.toLowerCase()).toBe(
      testConfig().addresses.jobRegistry.toLowerCase(),
    );
    expect(2n * HELD_LOCK).toBe(32_120n);
  });

  it("answers the pending withdrawal's exit_at, read from the registry for the signed-in owner", async () => {
    const exits: string[] = [];
    const { app } = build({
      chain: {
        views: {
          feeBps: 100,
          gasFee: 10_000n,
          depositFee: 2_000n,
          exitAt: ([owner]: readonly unknown[]) => {
            exits.push(String(owner).toLowerCase());
            return 1_800_086_400n;
          },
        },
      },
    });
    const res = await app.inject({ method: "GET", url: "/v1/balance", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ owner: OWNER, exit_at: 1_800_086_400 });
    expect(exits).toEqual([OWNER.toLowerCase()]);
  });

  it("floors available at 0 when the open orders reserve more than the balance", async () => {
    const { app } = build({ balance: 10_000n, held: 1 });
    const res = await app.inject({ method: "GET", url: "/v1/balance", headers: auth });
    expect(res.json()).toMatchObject({ balance: "0.01", reserved: "0.01606", available: "0" });
  });

  it("reads the signed-in wallet's balance and nobody else's", async () => {
    const { app } = build({ held: 1 });
    const other = getAddress(`0x${"66".repeat(20)}`);
    const res = await app.inject({ method: "GET", url: `/v1/balance?owner=${other}`, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ owner: OWNER, reserved: "0.01606" });
  });

  it("refuses a caller with no sign-in", async () => {
    const { app, stub } = build();
    const res = await app.inject({ method: "GET", url: "/v1/balance" });
    expect(res.statusCode).toBe(401);
    expect(stub.requests.filter((r) => r.method === "eth_call")).toHaveLength(0);
  });

  it("answers 503 retryably when the balance cannot be read", async () => {
    const { app } = build({ chain: { callError: unreachableEndpoint } });
    const res = await app.inject({ method: "GET", url: "/v1/balance", headers: auth });
    expect(res.statusCode).toBe(503);
    expect(res.headers["x-vorq-retryable"]).toBe("true");
  });
});

describe("POST /v1/deposits", () => {
  it("relays deposit(owner, value, validBefore, nonce, sig) from the relayer and answers the balance", async () => {
    const body = depositBody();
    const { app, stub } = build();
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ owner: OWNER, balance: "0.05", deposit_fee: "0.002" });
    expect(stub.simulated).toHaveLength(1);
    expect(stub.simulatedFrom[0]?.toLowerCase()).toBe(stub.chain.account.address.toLowerCase());
    expect(stub.relayed).toHaveLength(1);
    const call = decoded(stub.relayed[0] as Hex);
    expect(call.functionName).toBe("deposit");
    expect(call.args).toEqual([OWNER, 50_000n, BigInt(body.valid_before), NONCE, SIG]);
  });

  it("answers the balance and relays nothing for an authorization already used", async () => {
    const { app, stub } = build({ used: () => true });
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ owner: OWNER, available: "0.05" });
    expect(stub.simulated).toHaveLength(0);
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("answers the balance when the authorization landed between the read and the simulate", async () => {
    let reads = 0;
    const { app, stub } = build({
      used: () => (reads += 1) > 1,
      simulate: () => ({ kind: "opaque", data: "0x08c379a0" }),
    });
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect(res.statusCode).toBe(200);
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("409s a token's refusal with the token's own words", async () => {
    // `Error("ERC20: transfer amount exceeds balance")`, as the payment token reverts.
    const data =
      "0x08c379a0" +
      "0000000000000000000000000000000000000000000000000000000000000020" +
      "0000000000000000000000000000000000000000000000000000000000000026" +
      "45524332303a207472616e7366657220616d6f756e7420657863656564732062" +
      "616c616e63650000000000000000000000000000000000000000000000000000";
    const { app, stub } = build({ simulate: () => ({ kind: "opaque", data: data as `0x${string}` }) });
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "Error",
      message: "the chain refused this transaction: ERC20: transfer amount exceeds balance",
    });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("409s the chain's refusal by name and relays nothing", async () => {
    const { app, stub } = build({ simulate: () => ({ kind: "revert", errorName: "BadDepositValue" }) });
    const res = await app.inject({
      method: "POST",
      url: "/v1/deposits",
      headers: auth,
      payload: depositBody({ value: "0.002" }),
    });
    expect(res.statusCode).toBe(409);
    expect(res.headers["x-vorq-retryable"]).toBe("false");
    expect(res.json().error).toMatchObject({ type: "invalid_request_error", code: "BadDepositValue" });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("relays a contract wallet's long authorization for the token to check through ERC-1271", async () => {
    const { app, stub } = build({ chain: { code: { [OWNER.toLowerCase()]: "0xef0100" } } });
    const res = await app.inject({
      method: "POST",
      url: "/v1/deposits",
      headers: auth,
      payload: depositBody({ auth_sig: LONG_SIG }),
    });
    expect(res.statusCode).toBe(200);
    expect(decoded(stub.relayed[0] as Hex).args[4]).toBe(LONG_SIG);
  });

  it("answers wallet_not_deployed for a long authorization from an owner with no code, simulating nothing", async () => {
    const { app, stub } = build();
    const res = await app.inject({
      method: "POST",
      url: "/v1/deposits",
      headers: auth,
      payload: depositBody({ auth_sig: LONG_SIG }),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: "wallet_not_deployed", param: "owner" });
    expect(stub.requests.filter((r) => r.method === "eth_call")).toHaveLength(0);
  });

  it("reads no code for a 65-byte authorization: the token decides it", async () => {
    const { app, stub } = build();
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect(res.statusCode).toBe(200);
    expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(0);
  });

  it("refuses an authorization past MAX_OWNER_SIG_BYTES before any chain call", async () => {
    const { app, stub } = build();
    const res = await app.inject({
      method: "POST",
      url: "/v1/deposits",
      headers: auth,
      payload: depositBody({ auth_sig: `0x${"ab".repeat(MAX_OWNER_SIG_BYTES + 1)}` }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("auth_sig");
    expect(stub.requests).toHaveLength(0);
  });

  it("503s an endpoint that answers nothing, retryably, and relays nothing", async () => {
    const { app, stub } = build({ chain: { callError: unreachableEndpoint } });
    const res = await app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect(res.statusCode).toBe(503);
    expect(res.headers["x-vorq-retryable"]).toBe("true");
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("refuses a value finer than the token's decimals", async () => {
    const { app, stub } = build();
    const res = await app.inject({
      method: "POST",
      url: "/v1/deposits",
      headers: auth,
      payload: depositBody({ value: "0.0000001" }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("value");
    expect(stub.requests.filter((r) => r.method === "eth_call")).toHaveLength(0);
  });

  it("refuses a caller with no sign-in", async () => {
    const { app, stub } = build();
    const res = await app.inject({ method: "POST", url: "/v1/deposits", payload: depositBody() });
    expect(res.statusCode).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  it("counts relayed deposits against MONEY_RATE_LIMIT, and gives a refused one back", async () => {
    let refuse = true;
    const { app } = build({
      config: { moneyRateLimit: 1 },
      simulate: () => (refuse ? { kind: "revert", errorName: "BadDepositValue" } : { kind: "ok" }),
    });
    const send = () => app.inject({ method: "POST", url: "/v1/deposits", headers: auth, payload: depositBody() });
    expect((await send()).statusCode).toBe(409);
    refuse = false;
    expect((await send()).statusCode).toBe(200);
    const third = await send();
    expect(third.statusCode).toBe(429);
    expect(third.json().error.type).toBe("rate_limit_exceeded");
  });
});
