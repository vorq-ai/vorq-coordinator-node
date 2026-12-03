import { Type } from "typebox";
import { MAX_QUOTES } from "../../asks/push.js";
import { orphanBookFilter, POSTING_KNOWN } from "../../escrow/orphans.js";
import type { KeyEpochStart } from "../../escrow/release.js";
import { chainParams, type Chain, type ChainParams } from "../../chain/client.js";
import { viewRead } from "../chain-failure.js";
import {
  chainGate,
  requireChain,
  resolveProviderId,
  signerOf,
  signInGate,
  type App,
  type RouteDeps,
} from "../deps.js";
import { ApiError, badRequest } from "../errors.js";
import { budgeted, PAGE_MAX_LIMIT, pageOf, Paging } from "../paging.js";
import {
  Address,
  AsOfBlock,
  SIGN_IN,
  errors,
  Hex32,
  HexOut,
  Int,
  Nullable,
  SafeUint,
  Uint32,
  Usd,
  UsdOut,
} from "../schemas/common.js";
import { cid } from "../wire.js";
import { usdParam } from "../usd.js";
import { formatUsd } from "../../money.js";
import { leaseOpenJobs } from "../../match/lease.js";
import { upsertPresence } from "../../match/rank.js";
import { EFFECTIVE_CAP } from "./providers.js";

/**
 * The job book: the chain-shaped listing and detail, and the client-shaped view.
 *
 * **Openness is computed, never stored** (R3, R43). There is no `is_open`
 * column, the database rejects `ended_because = 5`, and every query that cares
 * writes the predicate out. A job past its expiry reads as
 * `state 3 / ended_because 5`, exactly as `getJob` reports it, while the stored
 * row is still what the reducer wrote.
 *
 * **The comparison is the contract's, to the second** (R78, A-D). `JobRegistry`
 * derives an ending only when `block.timestamp > j.expiresAt` (`:526`), and
 * `claim` lets a claim landing *at* `expiresAt` through with a comment saying so
 * (`AlreadyExpired` is strictly past `expiresAt`).
 * So a job whose `expires_at` is exactly now is **still open**. This node said
 * the opposite for one second: `expires_at > now` for Open and
 * `expires_at <= now` for expired, which hid a job the chain would still let a
 * provider claim and reported it `Cancelled` a second early. Nothing caught it
 * because every fixture probed a far future and a long past, never the edge —
 * which is R78's entire point, and it took writing the edge test to find that
 * the code, believed right, was wrong by one.
 */

/** The node's clock, as unix seconds, to compare against `expires_at`. */
export const NOW = "floor(extract(epoch from now()))::bigint";

/**
 * Open but past its expiry: the pair `getJob` reports as `state 3 / cause 5`.
 *
 * `<`, not `<=`: expired means `now > expires_at`, so equality is still open.
 */
export const EXPIRED = `(state = 0 AND expires_at < ${NOW})`;

/**
 * The chain-shaped job projection, with the view state computed the way the
 * contracts compute it. `state` and `ended_because` are the *derived* pair; the
 * stored columns are never rewritten (R3).
 */
const JOB_COLUMNS = `
  job_id, owner, c, model_id, sla_secs, designated, rate_in, rate_out,
  units_in, units_out, expires_at,
  CASE WHEN ${EXPIRED} THEN 3 ELSE state END AS state,
  CASE WHEN ${EXPIRED} THEN 5 ELSE ended_because END AS ended_because,
  provider_id, claimed_at, prompt_tok, cached_tok, completion_tok, rate_in_cached,
  task_cid, result_cid, posted_block, gas_fee, fee`;

/**
 * Per R45, every row type here is derived from the column's SQL type and not
 * from what is convenient at the call site: `BIGINT` and `NUMERIC` → `bigint`,
 * `SMALLINT` → `number`, `BYTEA` → `Buffer`.
 */
interface JobRow {
  job_id: Buffer;
  owner: Buffer;
  c: Buffer;
  model_id: bigint;
  sla_secs: bigint;
  designated: bigint;
  rate_in: bigint;
  rate_out: bigint;
  units_in: bigint;
  units_out: bigint;
  expires_at: bigint;
  state: number;
  ended_because: number;
  provider_id: bigint;
  claimed_at: bigint;
  prompt_tok: bigint;
  cached_tok: bigint;
  completion_tok: bigint;
  rate_in_cached: bigint;
  task_cid: Buffer;
  result_cid: Buffer;
  posted_block: bigint;
  gas_fee: bigint;
  fee: bigint;
}

/**
 * The chain-shaped row. `bigint`s and `Buffer`s are the serializer's problem.
 *
 * No `as_of_block`: it describes the *answer*, not the row, so it belongs once
 * on the envelope. The detail routes add it there, exactly as `/evm/providers`
 * does — repeating it on every element of a listing would be one copy per row of
 * a value that is the same for all of them.
 */
const evmJob = (row: JobRow, decimals: number) => ({
  job_id: row.job_id,
  owner: row.owner,
  c: row.c,
  model_id: row.model_id,
  sla_secs: row.sla_secs,
  designated: row.designated,
  rate_in: formatUsd(row.rate_in, decimals),
  rate_out: formatUsd(row.rate_out, decimals),
  units_in: row.units_in,
  units_out: row.units_out,
  expires_at: row.expires_at,
  state: row.state,
  ended_because: row.ended_because,
  provider_id: row.provider_id,
  claimed_at: row.claimed_at,
  prompt_tok: row.prompt_tok,
  cached_tok: row.cached_tok,
  completion_tok: row.completion_tok,
  rate_in_cached: formatUsd(row.rate_in_cached, decimals),
  task_cid: cid(row.task_cid),
  result_cid: cid(row.result_cid),
  posted_block: row.posted_block,
  gas_fee: formatUsd(row.gas_fee, decimals),
  fee: formatUsd(row.fee, decimals),
});

/**
 * The client-facing status, computed from the **view** state.
 *
 * A literal port of the emulator's `clientStatus` reads the stored state and
 * answers `queued` for an expired order — a job that can never be claimed. The
 * emulator materialised expiry; this node never does, so expiry has to be
 * resolved before the mapping, not after it.
 */
function clientStatus(state: number, endedBecause: number): string {
  switch (state) {
    case 0:
      return "queued";
    case 1:
      return "in_progress";
    case 2:
      return "completed";
    default:
      // 3 provider_fail, 4 reclaim — both are failures of delivery. 2 cancelled
      // and 5 expired are not: nobody was ever on the hook.
      return endedBecause === 3 || endedBecause === 4 ? "failed" : "cancelled";
  }
}

const clientJob = (row: JobRow, decimals: number, model: string | null, asOfBlock: bigint | null) => ({
  id: row.job_id,
  object: "job",
  model,
  status: clientStatus(row.state, row.ended_because),
  in_progress_at: row.claimed_at === 0n ? null : row.claimed_at,
  result_cid: cid(row.result_cid),
  vorq: {
    job_id: row.job_id,
    owner: row.owner,
    model_id: row.model_id,
    sla_secs: row.sla_secs,
    rate_in: formatUsd(row.rate_in, decimals),
    rate_out: formatUsd(row.rate_out, decimals),
    units_in: row.units_in,
    units_out: row.units_out,
    designated: row.designated,
    provider_id: row.provider_id,
    expires_at: row.expires_at,
    task_cid: cid(row.task_cid),
    prompt_tok: row.prompt_tok,
    cached_tok: row.cached_tok,
    completion_tok: row.completion_tok,
    rate_in_cached: formatUsd(row.rate_in_cached, decimals),
    state: row.state,
    ended_because: row.ended_because,
    gas_fee: formatUsd(row.gas_fee, decimals),
    fee: formatUsd(row.fee, decimals),
  },
  as_of_block: asOfBlock,
});

/**
 * Open: on the book, and claimable right now.
 *
 * `>=`, not `>`: the chain expires a job only once `now` is STRICTLY past
 * `expiresAt`, so the expiry second itself is still Open (R78).
 *
 * Exported and used twice — by the `Open` listing and by Plan 3's escrow-orphan
 * filter, which suppresses only what the book *advertises*. One definition on
 * purpose: two copies of this rule already disagreed once by a second, and the
 * orphan filter would have been the second copy.
 */
export const OPEN = `state = 0 AND expires_at >= ${NOW}`;

/** The four listings, one per chain state. Together they partition the book. */
const STATE_FILTERS = new Map<JobState, string>([
  ["Open", OPEN],
  ["Claimed", "state = 1"],
  ["Settled", "state = 2"],
  // An expired order fell out of Open and has to reappear here, or it is in
  // no listing at all.
  ["Cancelled", `(state = 3 OR ${EXPIRED})`],
]);

/**
 * The two orders the listing serves. Both are total (`job_id` breaks every
 * tie), which is what makes offset paging over them stable.
 *
 * `newest` puts an UNKNOWN block first: `posted_block = 0` is an order a node
 * accepted before it had indexed anything — the newest job on the book, not the
 * oldest (see `posted_before` below). `oldest` is the ascending order this route has
 * always served, where 0 is first for the same reason.
 */
const ORDERS = new Map<"oldest" | "newest", string>([
  ["oldest", "posted_block, job_id"],
  ["newest", "NULLIF(posted_block, 0) DESC NULLS FIRST, job_id DESC"],
]);

type JobState = "Open" | "Claimed" | "Settled" | "Cancelled";

const Cid = Nullable(Type.String({ description: "The storage name; `null` when not set." }));

const EvmJob = Type.Object({
  job_id: HexOut("keccak256(owner ‖ c)."),
  owner: HexOut(),
  c: HexOut("The commitment to the sealed container."),
  model_id: Int(),
  sla_secs: Int(),
  designated: Int("The provider the order is designated to; 0 for an open order."),
  rate_in: UsdOut(),
  rate_out: UsdOut(),
  units_in: Int(),
  units_out: Int(),
  expires_at: Int("Unix seconds."),
  state: Type.Integer({ description: "0 Open, 1 Claimed, 2 Settled, 3 Ended." }),
  ended_because: Type.Integer({
    description: "0 none, 2 cancelled, 3 provider fail, 4 reclaimed, 5 expired.",
  }),
  provider_id: Int(),
  claimed_at: Int(),
  prompt_tok: Int("The backend's prompt tokens settlement billed, clamped to units_in; 0 until settled."),
  cached_tok: Int("The cached share of prompt_tok, billed at rate_in_cached; 0 until settled."),
  completion_tok: Int(),
  rate_in_cached: UsdOut("USD per 1M cached prompt tokens settlement used, at most rate_in; 0 until settled."),
  task_cid: Cid,
  result_cid: Cid,
  posted_block: Int("0 when not yet known."),
  gas_fee: UsdOut(
    "The relay gas fee: the one quoted for an open order, the one `claim` locked once claimed. The " +
      "treasury keeps it on every exit of a claimed job.",
  ),
  fee: UsdOut("The protocol fee settlement took on top of the charge; 0 for a job that did not settle."),
});

const JobsQuery = Type.Object({
  state: Type.Optional(
    Type.Enum(["Open", "Claimed", "Settled", "Cancelled"], {
      description: "Cancelled includes expired.",
    }),
  ),
  model: Type.Optional(Uint32({ description: "An integer `model_id`." })),
  provider: Type.Optional(Uint32()),
  owner: Type.Optional(Address()),
  order: Type.Optional(
    Type.Enum(["oldest", "newest"], { default: "oldest" }),
  ),
  min_rate_in: Type.Optional(Usd()),
  min_rate_out: Type.Optional(Usd()),
  posted_before: Type.Optional(Uint32({ description: "Posted at or before this block." })),
  ...Paging,
});

const PollBody = Type.Object({
  free: Uint32({ description: "Slots the caller can start now, over every model: the most new leases this poll hands out." }),
  models: Type.Array(
    Type.Object({
      model_id: Uint32(),
      free: Uint32({ description: "This model's share of `free`, and its presence value." }),
      min_rate_out: Usd({ description: "Lease only bids paying at least this per 1M output units, in USD." }),
      min_rate_in: Type.Optional(Usd({ description: "Lease only bids paying at least this per 1M input units, in USD." })),
    }),
    { minItems: 1, maxItems: MAX_QUOTES },
  ),
});

/** One poll body: about 64 entries of four short fields. */
const MAX_POLL_BYTES = 32 * 1024;

/**
 * @param keyEpochStart when this node's custody of its key material began, or
 * `null` — read **fresh on every request**, because a handover replaces it
 * (Task 5) and a value captured at registration time would be wrong for the rest
 * of the process's life. Absent, and at `ESCROW_MODE=off`, nothing is
 * filtered.
 */
export function jobRoutes(
  gated: App,
  deps: RouteDeps,
  asOfBlock: () => Promise<bigint | null>,
  keyEpochStart: () => KeyEpochStart | null = () => null,
): void {
  const { db } = deps;
  const { decimals } = deps.config.addresses;
  // The summary prices escrow at the live `feeBps`, through the same 60 s cell
  // `/evm/chain` keeps, so the read is an `eth_call` a minute, not one a hit.
  let params: ChainParams | null = null;
  const configOf = (chain: Chain): ChainParams =>
    (params ??= chainParams(chain, deps.config.addresses));

  gated.get(
    "/evm/jobs",
    {
      schema: {
        tags: ["jobs"],
        summary: "The job book",
        description:
          "Ordered `posted_block, job_id` (or newest first), so filters — not deep paging — are how " +
          "a caller reaches the bids it can act on.",
        querystring: JobsQuery,
        response: {
          200: Type.Object({ jobs: Type.Array(EvmJob), as_of_block: AsOfBlock }),
          ...errors(400, 503),
        },
      },
    },
    async (request, reply) => {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    const { state, model, provider, owner } = request.query;

    if (state !== undefined) where.push(STATE_FILTERS.get(state) as string);

    // An integer `model_id`, not a model name (R26). Breaking change from the
    // emulator, and deliberate: the chain has no notion of a model name, and
    // resolving one here would make the book's filter depend on the catalog.
    if (model !== undefined) where.push(`model_id = ${bind(BigInt(model))}`);
    if (provider !== undefined) where.push(`provider_id = ${bind(BigInt(provider))}`);
    if (owner !== undefined) where.push(`owner = ${bind(Buffer.from(owner.slice(2), "hex"))}`);

    const orderBy = ORDERS.get(request.query.order ?? "oldest") as string;

    /**
     * **No index was added for these three, and the measurement says why.**
     *
     * Measured on a seeded 500 k-row book (200 k open, ~25 k open per model)
     * against `jobs_open (model_id, state, expires_at)`: with and without the
     * filters the plan is the *same shape* — one bitmap index scan on
     * `jobs_open`, then these predicates as a `Filter`, then the top-N sort —
     * and touches the *same* 17 242 heap blocks. The rows were already being
     * fetched, so the filters are structurally free and there is no regression
     * to index away. A probe `(model_id, rate_out) WHERE state = 0` did cut the
     * heap fetch to ~2 400 blocks at a highly selective floor, but the floor is
     * load-derived and moves, the planner declined the index outright at the
     * median, and a new `CREATE INDEX` migration is a non-concurrent build
     * under the migration advisory lock, on the node's hottest write table.
     *
     * **Reopen when** a `GET /evm/jobs` sweep carrying these filters exceeds
     * ~50 ms in Fastify's own request log (`responseTime` on the `res` line;
     * `main.ts` runs with `logger: true`). Latency is the whole trigger — the
     * ~25 k-open-rows-per-model figure above is where it was measured and found
     * fine, so it is a calibration point and not a threshold to wait for.
     *
     * **What the remedy does not cover.** A sweep sent *without* `model` cannot
     * use `jobs_open` at all — its leading column is `model_id` — and already
     * parallel-seq-scans the whole table today, filters or no filters. That plan
     * degrades with the size of the whole book rather than one model's slice,
     * and a `(model_id, rate_out)` index would not touch it. If that is the path
     * that gets slow, the answer is a different index, or requiring `model`.
     */
    /**
     * The book, narrowed to what a caller can actually act on.
     *
     * This exists because the listing is **bounded and, by default, ordered
     * oldest-first**: `PAGE_DEFAULT_LIMIT` rows of `ORDER BY posted_block,
     * job_id`. A caller that does not page therefore reads the hundred oldest
     * open bids and nothing else, so on a large book a queue of cheap stale
     * orders hides every profitable bid permanently behind it — a provider
     * sitting idle in front of work it would take. Paging past that is
     * `OFFSET n` at O(n) and the wrong answer (see `paging.ts`); filtering here
     * is the right one.
     *
     * The USD floors are converted to the atomic rates the rows hold.
     */
    const { min_rate_in: minRateIn, min_rate_out: minRateOut } = request.query;
    if (minRateOut !== undefined) {
      where.push(`rate_out >= ${bind(usdParam(minRateOut, decimals, "min_rate_out", true).toString())}`);
    }
    if (minRateIn !== undefined) {
      where.push(`rate_in >= ${bind(usdParam(minRateIn, decimals, "min_rate_in", true).toString())}`);
    }

    /**
     * Bid age, in the only unit the row actually carries. `posted_block` is the
     * index cursor when an open order was accepted (the claim's block once it is
     * claimed), and the envelope carries `as_of_block` — so age is
     * `as_of_block - posted_block` from data already on the wire. Nothing here
     * derives or stores a time, and no column is added. `<=`, so the named block
     * is included: "posted by block N".
     *
     * **{@link POSTING_KNOWN} is not optional here (I9).** `posted_block` is
     * `DEFAULT 0` and 0 means *unknown*, never *ancient*: an order accepted by a
     * node that had indexed nothing yet reads 0 on exactly the newest jobs in
     * the book. Without the guard every such bid
     * satisfies *every* `posted_before` bound and is served to an age-filtering
     * caller as maximally old, which is the answer inverted. Excluding it is the
     * right call and costs nothing: a caller asking for old bids is not asking
     * for this one, and an unfiltered sweep — the normal case — never reaches
     * this clause. Same constant as the escrow-orphan clause below, so the two
     * readings of block 0 cannot diverge.
     */
    const postedBefore = request.query.posted_before;
    if (postedBefore !== undefined) {
      where.push(`(${POSTING_KNOWN} AND posted_block <= ${bind(BigInt(postedBefore))})`);
    }

    // Plan 3, Task 6: an open, undesignated job posted before this node's keys
    // began carries a wrap naming a key nobody holds, so the book stops offering
    // it. ANDed in unconditionally rather than only under `state=Open`, because
    // the unfiltered listing advertises open jobs too — a guard fixed on one
    // door and not its sibling is this project's recurring defect. The clause
    // carries its own openness term, so nothing outside the Open book is
    // touched. Nothing is deleted and no detail route filters: see
    // `escrow/orphans.ts`.
    const orphans = orphanBookFilter(deps.config.escrow.mode, keyEpochStart(), OPEN, bind);
    if (orphans !== null) where.push(orphans);

    // A total order, which is what makes paging over it stable: `posted_block`
    // alone ties for every job posted in the same block.
    const page = pageOf(request.query);
    const asOf = await asOfBlock();
    const { rows } = await db.query<JobRow>(
      `SELECT ${JOB_COLUMNS} FROM jobs` +
        (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
        ` ORDER BY ${orderBy} LIMIT ${bind(page.limit)} OFFSET ${bind(page.offset)}`,
      params,
    );

    return { jobs: budgeted(rows, page, reply, (row) => evmJob(row, decimals)), as_of_block: asOf };
    },
  );

  /**
   * The provider poll: the open book as **this provider's** assignments. A work
   * queue with a visibility timeout, where the caller states what it will
   * accept (per model, its floors) and how much it can start (`free`, overall
   * and per model), and the node hands it the oldest open jobs that pass, for
   * `MATCH_LEASE_MS`, then answers only what the caller holds. Nobody else sees
   * those rows on their poll until the lease lapses; the chain still decides
   * every claim.
   *
   * Every open job is a **held order** — an order this node accepted and no
   * provider has claimed yet, kept as an open row off chain
   * (`match/held.ts`). The claim the daemon signs puts it on chain.
   *
   * The same call is the heartbeat: it records the caller's presence for each
   * model — free slots and freshness, never the floors, which are used here
   * and discarded — so a daemon that stops polling stops being named on a
   * challenge one liveness window later.
   *
   * **The one door that reads identity from the sign-in.** Every other
   * provider door takes its identity from an operator signature, and R14 keeps
   * the sign-in a transport gate. Here there is nothing to sign — a poll
   * authorises nothing — so the signed-in address is the only identity there
   * is, resolved to its registry id on every poll. An address that resolves to
   * none is refused: nobody leases to an id that does not exist.
   */
  gated.post(
    "/evm/poll",
    {
      bodyLimit: MAX_POLL_BYTES,
      onRequest: signInGate(deps),
      schema: {
        tags: ["jobs"],
        summary: "The provider poll",
        description:
          "Leases matching open jobs to the signed-in provider, per model and within the overall `free`, " +
          "and answers every open job it holds on the models named, ordered `posted_block, job_id`. " +
          "Also the provider's liveness heartbeat, per model.",
        security: SIGN_IN,
        body: PollBody,
        response: {
          200: Type.Object({
            jobs: Type.Array(EvmJob),
            capacity: Nullable(
              Int("The caller's effective capacity, as `GET /evm/providers/{id}`; `null` until the index holds it."),
            ),
            as_of_block: AsOfBlock,
          }),
          ...errors(400, 401, 403, 413, 503),
        },
      },
    },
    async (request, reply) => {
    const seen = new Set<number>();
    for (const entry of request.body.models) {
      if (seen.has(entry.model_id)) throw badRequest(`model_id ${entry.model_id} is named twice`, "models");
      seen.add(entry.model_id);
    }
    const offers = request.body.models.map((entry, i) => ({
      modelId: BigInt(entry.model_id),
      free: BigInt(entry.free),
      minRateOut: usdParam(entry.min_rate_out, decimals, `models[${i}].min_rate_out`, true),
      minRateIn:
        entry.min_rate_in === undefined
          ? null
          : usdParam(entry.min_rate_in, decimals, `models[${i}].min_rate_in`, true),
    }));

    const [providerId, known, asOf] = await Promise.all([
      resolveProviderId(deps, signerOf(request)),
      db.query<{ model_id: bigint }>("SELECT model_id FROM models WHERE model_id = ANY($1::bigint[])", [
        offers.map((offer) => offer.modelId.toString()),
      ]),
      asOfBlock(),
    ]);
    if (providerId === 0n) {
      throw new ApiError(
        403,
        "authentication",
        "the signed-in address is not a registered provider operator: leases are held by registry id",
        null,
        "not_registered",
      );
    }
    // The catalog bounds the presence table at providers x models. Without
    // this one registered provider could write a row per uint32.
    const catalog = new Set(known.rows.map((row) => row.model_id));
    const missing = offers.findIndex((offer) => !catalog.has(offer.modelId));
    if (missing !== -1) {
      throw badRequest(`models[${missing}].model_id is not in the catalog`, `models[${missing}].model_id`);
    }

    // The open book as the list advertises it, then one model and its floors,
    // each bound into the caller's own parameter list.
    const epoch = keyEpochStart();
    const bookOf = (bind: (value: unknown) => string): string => {
      const orphans = orphanBookFilter(deps.config.escrow.mode, epoch, OPEN, bind);
      return orphans === null ? OPEN : `${OPEN} AND ${orphans}`;
    };
    const termsOf = (offer: (typeof offers)[number], bind: (value: unknown) => string): string => {
      const terms = [`model_id = ${bind(offer.modelId)}`, `rate_out >= ${bind(offer.minRateOut.toString())}`];
      if (offer.minRateIn !== null) terms.push(`rate_in >= ${bind(offer.minRateIn.toString())}`);
      return `(${terms.join(" AND ")})`;
    };

    await db.tx(async (tx) => {
      for (const offer of offers) {
        await upsertPresence(tx, { providerId, modelId: offer.modelId, freeSlots: offer.free });
      }
      await leaseOpenJobs(tx, {
        providerId,
        free: BigInt(request.body.free),
        page: PAGE_MAX_LIMIT,
        leaseMs: deps.config.match.leaseMs,
        offers: offers.map((offer) => {
          const params: unknown[] = [];
          const bind = (value: unknown): string => `$${params.push(value)}`;
          return { free: offer.free, filter: `${bookOf(bind)} AND ${termsOf(offer, bind)}`, params };
        }),
      });
    });

    const params: unknown[] = [];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    const page = { limit: PAGE_MAX_LIMIT, offset: 0 };
    const [{ rows }, cap] = await Promise.all([
      db.query<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM jobs WHERE ${bookOf(bind)}` +
          " AND job_id IN (SELECT job_id FROM job_leases" +
          ` WHERE provider_id = ${bind(providerId.toString())} AND expires_at > now())` +
          ` AND (${offers.map((offer) => termsOf(offer, bind)).join(" OR ")})` +
          ` ORDER BY posted_block, job_id LIMIT ${bind(page.limit)}`,
        params,
      ),
      db.query<{ capacity: bigint }>(`SELECT ${EFFECTIVE_CAP} AS capacity FROM providers p WHERE p.provider_id = $1`, [
        providerId.toString(),
      ]),
    ]);

    return {
      jobs: budgeted(rows, page, reply, (row) => evmJob(row, decimals)),
      capacity: cap.rows[0]?.capacity ?? null,
      as_of_block: asOf,
    };
    },
  );

  /**
   * One wallet's totals: counts and the escrow ceilings summed, per model.
   *
   * `ceiling` is `JobRegistry._atomicCharge` (`JobRegistry.sol:616-628`) in
   * integer NUMERIC arithmetic — `div()` is exact integer division, `+ 999999`
   * makes it a ceiling, `GREATEST(1, …)` is the contract's one-unit floor.
   * Never `/` and `CEIL` on NUMERIC: the quotient's scale is the planner's
   * choice, not the contract's. `completed` is the stored `state = 2`; expiry
   * never rewrites a settled row.
   *
   * `owner` is REQUIRED: per owner this walks `jobs_owner`; over the whole
   * book it is a full scan any anonymous caller could trigger. Unpaged, because
   * `post` validates `model_id` against the catalog, so a wallet's groups are
   * bounded by the catalog.
   */
  const Totals = {
    jobs: Int(),
    completed: Int(),
    escrowed: UsdOut(
      "What claims lock, summed: each cap, the protocol fee on it at today's `fee_bps`, and its gas fee, in USD.",
    ),
  };

  gated.get(
    "/evm/jobs/summary",
    {
      onRequest: chainGate(deps.chain),
      schema: {
        tags: ["jobs"],
        summary: "One wallet's totals",
        description: "Counts and summed escrow, overall and per model.",
        querystring: Type.Object({ owner: Address() }),
        response: {
          200: Type.Object({
            ...Totals,
            by_model: Type.Array(Type.Object({ model_id: Int(), ...Totals })),
            as_of_block: AsOfBlock,
          }),
          ...errors(400, 503),
        },
      },
    },
    async (request) => {
    const key = Buffer.from(request.query.owner.slice(2), "hex");
    const chain = requireChain(deps.chain);
    const asOf = await asOfBlock();
    // R77: an unreadable `feeBps` is an unreachable endpoint, never a verdict on this GET.
    const feeBps = await viewRead("config_read", () => configOf(chain).feeBps());

    const { rows } = await db.query<{
      model_id: bigint;
      jobs: bigint;
      completed: bigint;
      escrowed: bigint;
    }>(
      `SELECT model_id,
              COUNT(*) AS jobs,
              COUNT(*) FILTER (WHERE state = 2) AS completed,
              SUM(ceiling + div(ceiling * $2, 10000) + gas_fee) AS escrowed
         FROM (
           SELECT model_id, state, gas_fee,
                  GREATEST(1, div(rate_in * units_in + rate_out * units_out + 999999, 1000000)) AS ceiling
             FROM jobs
            WHERE owner = $1
         ) j
        GROUP BY model_id
        ORDER BY model_id`,
      [key, feeBps],
    );

    const total = { jobs: 0n, completed: 0n, escrowed: 0n };
    const byModel = rows.map((row) => {
      total.jobs += row.jobs;
      total.completed += row.completed;
      total.escrowed += row.escrowed;
      return {
        model_id: row.model_id,
        jobs: row.jobs,
        completed: row.completed,
        escrowed: formatUsd(row.escrowed, decimals),
      };
    });
    return {
      ...total,
      escrowed: formatUsd(total.escrowed, decimals),
      by_model: byModel,
      as_of_block: asOf,
    };
    },
  );

  /**
   * One job from the projection, or a 404. **Never a chain read.**
   *
   * Every order this node accepts is a row from the moment it is accepted
   * (`match/held.ts`), so a miss is a job **this node** has no record of. A job
   * claimed through another coordinator `404`s until its indexed log reaches the
   * index. A caller walking random ids costs one indexed `SELECT` each.
   */
  async function jobRow(jobId: string): Promise<JobRow> {
    const key = Buffer.from(jobId.slice(2), "hex");
    const { rows } = await db.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE job_id = $1`, [key]);
    const row = rows[0];
    if (row !== undefined) return row;

    throw new ApiError(404, "not_found", `no such job: ${jobId}`);
  }

  gated.get(
    "/evm/jobs/:job_id",
    {
      schema: {
        tags: ["jobs"],
        summary: "Read one job",
        params: Type.Object({ job_id: Hex32() }),
        response: {
          200: Type.Object({ ...EvmJob.properties, as_of_block: AsOfBlock }),
          ...errors(400, 404, 503),
        },
      },
    },
    async (request) => {
    const row = await jobRow(request.params.job_id);
    // Read **after** the row, unlike the listings: a row this node wrote itself
    // can be newer than the cursor, and a stamp taken before the read would
    // understate the freshness of the answer it goes out with.
    const asOf = await asOfBlock();
    return { ...evmJob(row, decimals), as_of_block: asOf };
    },
  );

  gated.get(
    "/v1/jobs/:id",
    {
      schema: {
        tags: ["jobs"],
        summary: "Read one job (client view)",
        description: "`status` is computed from the chain state, expiry included.",
        params: Type.Object({ id: Hex32({ description: "The job id." }) }),
        response: {
          200: Type.Object({
            id: HexOut(),
            object: Type.Literal("job"),
            model: Nullable(Type.String()),
            status: Type.Union(
              ["queued", "in_progress", "completed", "failed", "cancelled"].map((s) => Type.Literal(s)),
            ),
            in_progress_at: Nullable(Int("Unix seconds of the claim.")),
            result_cid: Cid,
            vorq: Type.Object({
              job_id: HexOut(),
              owner: HexOut(),
              model_id: Int(),
              sla_secs: Int(),
              rate_in: UsdOut(),
              rate_out: UsdOut(),
              units_in: Int(),
              units_out: Int(),
              designated: Int(),
              provider_id: Int(),
              expires_at: Int(),
              task_cid: Cid,
              prompt_tok: Int(),
              cached_tok: Int(),
              completion_tok: Int(),
              rate_in_cached: UsdOut(),
              state: Type.Integer(),
              ended_because: Type.Integer(),
              gas_fee: UsdOut(),
              fee: UsdOut(),
            }),
            as_of_block: AsOfBlock,
          }),
          ...errors(400, 404, 503),
        },
      },
    },
    async (request) => {
    const row = await jobRow(request.params.id);
    const asOf = await asOfBlock();
    // Left as its own read rather than a join: the catalog is tiny, and a job
    // whose model was never registered still has to be servable.
    const { rows } = await db.query<{ name: string }>(
      "SELECT name FROM models WHERE model_id = $1",
      [row.model_id],
    );
    return clientJob(row, decimals, rows[0]?.name ?? null, asOf);
    },
  );
}
