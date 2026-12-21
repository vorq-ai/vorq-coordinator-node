import type { FastifyInstance, FastifyReply } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { budgeted, PAGE_ENVELOPE_BYTES, PAGE_MAX_BYTES } from "../src/api/paging.js";
import { openDb, type Db } from "../src/db/db.js";
import type { Indexer, IndexerStatus } from "../src/index/indexer.js";
import { stubChain, testConfig } from "./support/stub-chain.js";

/**
 * `GET /v1/sync/models`: what a sync caller signs its first call from, in one
 * answer. Against Postgres, because the answer is a join over the index and
 * the operator's endpoint rows; the chain is the canned endpoint.
 *
 *   TEST_DATABASE_URL=postgres://vorq:vorq@localhost:5433/vorq npm test
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_SCHEMA = "vorq_sync_models_test";

const ready = (cursor: bigint): IndexerStatus => ({ cursor, head: cursor, ready: true, forked: null });

const indexer = (): Indexer => ({
  coldStart: async () => undefined,
  poll: async () => undefined,
  status: async () => ready(4242n),
  start: async () => undefined,
  stop: async () => undefined,
});

/** What a `SyncCall` is signed under: the address book, the indexed fee and the consent constant. */
const CHAIN = {
  chain_id: 97,
  contracts: {
    job_registry: "0x1111111111111111111111111111111111111111",
    provider_registry: "0x2222222222222222222222222222222222222222",
    ask_registry: "0x3333333333333333333333333333333333333333",
    usdc: "0x4444444444444444444444444444444444444444",
  },
  decimals: 6,
  token_domain: { name: "USDC", version: "2" },
  fee_bps: 100,
  sync_consent_secs: 259_200,
};

const NO_LIMITS = {
  context_length: null,
  max_output_tokens: null,
  input_modalities: null,
  supported_parameters: null,
};

describe("budgeted", () => {
  const reply = () => {
    const headers: Record<string, string> = {};
    return { headers, reply: { header: (k: string, v: string) => (headers[k] = v) } as unknown as FastifyReply };
  };

  it("charges the bytes the body carries beside its rows", () => {
    // Two rows that fit the budget with the envelope alone, exactly.
    const first = PAGE_MAX_BYTES - PAGE_ENVELOPE_BYTES - 1 - 10;
    const rows = ["x".repeat(first - 2), "y".repeat(10 - 2)];
    const page = { limit: 2, offset: 0 };

    const plain = reply();
    expect(budgeted(rows, page, plain.reply, (row) => row)).toHaveLength(2);
    expect(plain.headers["x-vorq-page-truncated"]).toBe("false");

    const charged = reply();
    expect(budgeted(rows, page, charged.reply, (row) => row, 1)).toHaveLength(1);
    expect(charged.headers).toEqual({ "x-vorq-page-truncated": "true", "x-vorq-next-offset": "1" });
  });
});

describe.skipIf(!TEST_DATABASE_URL)("GET /v1/sync/models", () => {
  let db: Db;
  let app: FastifyInstance;
  const open: FastifyInstance[] = [];

  const get = (url: string, server: FastifyInstance = app) => server.inject({ method: "GET", url });

  const model = (modelId: number, name: string, enabled = true) =>
    db.query("INSERT INTO models (model_id, name, enabled) VALUES ($1, $2, $3)", [modelId, name, enabled]);
  const provider = (providerId: number, listed = true) =>
    db.query("INSERT INTO providers (provider_id, operator, listed) VALUES ($1, $2, $3)", [
      providerId,
      Buffer.alloc(20, providerId),
      listed,
    ]);
  const endpoint = (providerId: number) =>
    db.query("INSERT INTO provider_endpoints (provider_id, url) VALUES ($1, $2)", [
      providerId,
      `https://p${providerId}.provider.vorq.test`,
    ]);
  /** An ask, rates atomic at 6 decimals. */
  const ask = (providerId: number, modelId: number, sla: number, rateIn: number, rateOut: number) =>
    db.query("INSERT INTO asks_chain VALUES ($1, $2, $3, $4, $5)", [providerId, modelId, sla, rateIn, rateOut]);
  /** A listed provider with an endpoint. */
  const callable = async (providerId: number) => {
    await provider(providerId);
    await endpoint(providerId);
  };

  beforeAll(async () => {
    const options = encodeURIComponent(`-c search_path=${TEST_SCHEMA}`);
    const url = TEST_DATABASE_URL as string;
    db = openDb(`${url}${url.includes("?") ? "&" : "?"}options=${options}`);
    await db.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    await db.migrate();

    const config = testConfig({ dbUrl: TEST_DATABASE_URL as string });
    app = buildApp({
      db,
      indexer: indexer(),
      config,
      chain: stubChain(config, { latestBlock: 1000n, views: { feeBps: 100 } }).chain,
    });
    open.push(app);
  });

  afterAll(async () => {
    for (const server of open) await server.close();
    await db.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.close();
  });

  beforeEach(async () => {
    for (const table of ["models", "providers", "asks_chain", "provider_endpoints", "quotes_live", "cursor", "chain_fees"]) {
      await db.query(`DELETE FROM ${table}`);
    }
    // The fee the reducer projects from `FeesChanged`.
    await db.query("INSERT INTO chain_fees (fee_bps) VALUES (100)");
    await db.query(
      "INSERT INTO cursor (id, block_number, block_hash) VALUES (1, 4242, '0xbebebebebebebebebebebebebebebebebebebebebebebebebebebebebebebebe')",
    );
  });

  it("serves the chain context, each model's limits and its provider, as one answer", async () => {
    await model(28, "org/with-limits");
    await model(29, "org/without-limits");
    await db.query(
      `UPDATE models SET context_length = 1048576, max_output_tokens = 131072,
              input_modalities = '{text,image}', supported_parameters = '{tools}'
        WHERE model_id = 28`,
    );
    await callable(3);
    await ask(3, 28, 0, 120_000, 450_000);
    await ask(3, 29, 0, 1_000_000, 2_000_000);
    // A cached rate listed beside the 28 sync ask.
    await db.query(
      `INSERT INTO quotes_live (provider_id, snapshot, signature, signed_at, rates_in_cached)
       VALUES (3, '{}'::jsonb, $1, 1, '{"28:0": "19000"}'::jsonb)`,
      [Buffer.alloc(65, 1)],
    );

    const res = await get("/v1/sync/models");

    expect(res.statusCode).toBe(200);
    expect(res.headers["x-vorq-page-truncated"]).toBe("false");
    expect(res.json()).toEqual({
      chain: CHAIN,
      models: [
        {
          model: "org/with-limits",
          model_id: 28,
          context_length: 1048576,
          max_output_tokens: 131072,
          input_modalities: ["text", "image"],
          supported_parameters: ["tools"],
          providers: [
            {
              provider_id: 3,
              endpoint: "https://p3.provider.vorq.test",
              rate_in: "0.12",
              rate_in_cached: "0.019",
              rate_out: "0.45",
            },
          ],
        },
        {
          model: "org/without-limits",
          model_id: 29,
          ...NO_LIMITS,
          providers: [
            {
              provider_id: 3,
              endpoint: "https://p3.provider.vorq.test",
              rate_in: "1",
              rate_in_cached: "1",
              rate_out: "2",
            },
          ],
        },
      ],
      as_of_block: 4242,
    });
  });

  it("serves the indexed fee, not the chain's", async () => {
    await db.query("UPDATE chain_fees SET fee_bps = 250");
    expect((await get("/v1/sync/models")).json().chain.fee_bps).toBe(250);
    // `/evm/chain` still reads the registry.
    expect((await get("/evm/chain")).json().fee_bps).toBe(100);
  });

  it("answers 503 not_ready, retryably, while the index holds no fee", async () => {
    await db.query("DELETE FROM chain_fees");
    const res = await get("/v1/sync/models");
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toEqual({
      message: "the index holds no fee yet",
      type: "not_ready",
      param: null,
      code: null,
    });
    expect(res.headers["x-vorq-retryable"]).toBe("true");
  });

  it("lists only sync asks of listed providers with an endpoint, of enabled models", async () => {
    await model(1, "org/callable");
    await model(2, "org/no-endpoint");
    await model(3, "org/unlisted");
    await model(4, "org/disabled", false);
    await model(5, "org/timed-only");
    await callable(10);
    await provider(11); // listed, no endpoint
    await provider(12, false); // unlisted, with an endpoint
    await endpoint(12);
    await ask(10, 1, 0, 1, 1);
    await ask(11, 2, 0, 1, 1);
    await ask(12, 3, 0, 1, 1);
    await ask(10, 4, 0, 1, 1);
    await ask(10, 5, 3600, 1, 1);
    // Model 1 also has a timed ask and an endpoint-less provider: neither is an entry.
    await ask(10, 1, 3600, 1, 1);
    await ask(11, 1, 0, 1, 1);

    const res = await get("/v1/sync/models");

    expect(res.json().models.map((m: { model: string }) => m.model)).toEqual(["org/callable"]);
    expect(res.json().models[0].providers.map((p: { provider_id: number }) => p.provider_id)).toEqual([10]);
  });

  it("orders a model's providers cheapest first, a tie by the lower id", async () => {
    await model(7, "org/m");
    for (const id of [4, 5, 6]) await callable(id);
    await ask(6, 7, 0, 300, 300); // 600
    await ask(5, 7, 0, 100, 400); // 500, the tie
    await ask(4, 7, 0, 400, 100); // 500, the tie, lower id

    const res = await get("/v1/sync/models");

    expect(res.json().models[0].providers.map((p: { provider_id: number }) => p.provider_id)).toEqual([4, 5, 6]);
  });

  it("narrows to one name; an unknown or non-sync name answers an empty list", async () => {
    await model(1, "org/a:fp8");
    await model(2, "org/b");
    await model(3, "org/timed");
    await callable(10);
    await ask(10, 1, 0, 1, 1);
    await ask(10, 2, 0, 1, 1);
    await ask(10, 3, 86400, 1, 1);

    const known = await get(`/v1/sync/models?model=${encodeURIComponent("org/a:fp8")}`);
    expect(known.statusCode).toBe(200);
    expect(known.json().models.map((m: { model_id: number }) => m.model_id)).toEqual([1]);

    for (const name of ["org/nope", "org/timed"]) {
      const res = await get(`/v1/sync/models?model=${encodeURIComponent(name)}`);
      expect(res.statusCode, name).toBe(200);
      expect(res.json(), name).toEqual({ chain: CHAIN, models: [], as_of_block: 4242 });
    }
  });

  it("pages over models by name, a model with all its providers", async () => {
    await model(1, "org/c");
    await model(2, "org/a");
    await model(3, "org/b");
    await callable(10);
    await callable(11);
    for (const id of [1, 2, 3]) {
      await ask(10, id, 0, 1, 1);
      await ask(11, id, 0, 2, 2);
    }

    const first = await get("/v1/sync/models?limit=2");
    const second = await get("/v1/sync/models?limit=2&offset=2");

    expect(first.json().models.map((m: { model: string }) => m.model)).toEqual(["org/a", "org/b"]);
    expect(second.json().models.map((m: { model: string }) => m.model)).toEqual(["org/c"]);
    for (const res of [first, second]) {
      expect(res.headers["x-vorq-page-truncated"]).toBe("false");
      for (const m of res.json().models) expect(m.providers).toHaveLength(2);
    }
  });

  it("answers 503 on a node with no chain, as /evm/chain does", async () => {
    const chainless = buildApp({ db, indexer: indexer(), config: testConfig({ dbUrl: TEST_DATABASE_URL as string }) });
    open.push(chainless);

    for (const url of ["/v1/sync/models", "/evm/chain"]) {
      const res = await get(url, chainless);
      expect(res.statusCode, url).toBe(503);
      expect(res.json().error, url).toMatchObject({ type: "chain_unreachable" });
      expect(res.headers["x-vorq-retryable"], url).toBe("true");
    }
  });

  it("makes no chain call once the consent constant is read", async () => {
    const config = testConfig({ dbUrl: TEST_DATABASE_URL as string });
    const stub = stubChain(config, { views: { feeBps: 100 } });
    const server = buildApp({ db, indexer: indexer(), config, chain: stub.chain });
    open.push(server);

    const first = await get("/v1/sync/models", server);
    expect(first.statusCode).toBe(200);
    // `SYNC_CONSENT`, once; no head read and no `feeBps`.
    expect(stub.requests.map((r) => r.method)).toEqual(["eth_call"]);

    stub.requests.length = 0;
    for (let i = 0; i < 3; i++) await get("/v1/sync/models", server);
    expect(stub.requests).toEqual([]);
  });

  it("resolves a probe by name against enabled models, and answers the id", async () => {
    await model(1, "org/live");
    await model(2, "org/retired", false);
    const probe = (body: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/v1/jobs",
        payload: { sla_secs: 0, units_in: 10, units_out: 20, ...body },
      });

    const byName = await probe({ model: "org/live" });
    expect(byName.statusCode).toBe(402);
    expect(byName.json()).toEqual({ model_id: 1, candidates: [] });

    const retired = await probe({ model: "org/retired" });
    expect(retired.statusCode).toBe(404);
    expect(retired.json().error.code).toBe("model_not_found");
  });
});
