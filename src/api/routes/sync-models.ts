import { Type } from "typebox";
import { CACHED_RATE_SQL } from "../../asks/push.js";
import { chainParams, type Chain, type ChainParams } from "../../chain/client.js";
import { formatUsd } from "../../money.js";
import { viewRead } from "../chain-failure.js";
import { chainGate, requireChain, type App, type RouteDeps } from "../deps.js";
import { ApiError } from "../errors.js";
import { budgeted, pageOf, Paging } from "../paging.js";
import { AsOfBlock, errors, Int, UsdOut } from "../schemas/common.js";
import { toJsonText } from "../serialize.js";
import { LIMIT_COLUMNS, limitsOf, ModelLimits, type LimitRow } from "./catalog.js";
import { ChainContext } from "./relay.js";

/**
 * `GET /v1/sync/models` — everything a sync caller signs its first call from,
 * in one answer: the chain values a `SyncCall` is signed under, and per model
 * its limits and every provider it can call, with the endpoint and the rates.
 *
 * A provider entry is a sync ask (`sla` 0) of a listed provider that has an
 * endpoint (`provider_endpoints`): exactly what `POST /sync/holds` can price
 * and a caller can reach. A model is listed when it is enabled and has at least
 * one entry, and its entries are cheapest first.
 *
 * Gated, because the asks are the index's, and stamped `as_of_block`. A request
 * makes no chain call: `fee_bps` is the indexed `FeesChanged` (`chain_fees`),
 * `sync_consent_secs` the contract constant read once per process, and the rest
 * the address book.
 */

/** `GET /evm/chain`'s object less the head and the poll interval: what the signature needs. */
const SyncChain = Type.Omit(ChainContext, ["head_block", "block_time_ms"]);

const SyncProvider = Type.Object({
  provider_id: Int(),
  endpoint: Type.String({ description: "The provider's base URL, no path; the OpenAI base URL is `<endpoint>/v1`." }),
  rate_in: UsdOut("USD per 1M input units."),
  rate_in_cached: UsdOut(
    "USD per 1M cached input units, at most `rate_in`; equals `rate_in` when the provider lists no discount.",
  ),
  rate_out: UsdOut("USD per 1M output units."),
});

const SyncModel = Type.Object({
  model: Type.String({ description: "The model name, org-qualified." }),
  model_id: Int("The on-chain id a `SyncCall` hold names."),
  ...ModelLimits,
  providers: Type.Array(SyncProvider, { description: "Cheapest first: `rate_in + rate_out`, then `provider_id`." }),
});

/** One row per entry, or one row of nulls beside the fee when no model has an entry. */
type EntryRow = { fee_bps: bigint | null } & (
  | ({ model_id: bigint; name: string; provider_id: bigint; endpoint: string } & LimitRow & {
        rate_in: bigint;
        rate_out: bigint;
        rate_in_cached: bigint;
      })
  | { model_id: null }
);
type Entry = Extract<EntryRow, { model_id: bigint }>;

export function syncModelRoutes(gated: App, deps: RouteDeps, asOfBlock: () => Promise<bigint | null>): void {
  const { addresses } = deps.config;
  const { decimals } = addresses;
  // Built on first use and kept, as every route's own: `syncConsent` is a
  // constant, so after its first read this route makes no chain call.
  let params: ChainParams | null = null;
  const paramsOf = (chain: Chain): ChainParams => (params ??= chainParams(chain, addresses));

  gated.get(
    "/v1/sync/models",
    {
      onRequest: chainGate(deps.chain),
      schema: {
        tags: ["sync"],
        summary: "Sync models",
        description:
          "Every enabled model a sync call can reach, by name, with its limits and its providers cheapest " +
          "first, and the chain values a `SyncCall` is signed under: what a caller needs to sign its first call. " +
          "`model` narrows the answer to one name; a name with no provider answers an empty list.",
        querystring: Type.Object({
          model: Type.Optional(Type.String({ description: "A model name, org-qualified." })),
          ...Paging,
        }),
        response: {
          200: Type.Object({
            chain: SyncChain,
            models: Type.Array(SyncModel),
            as_of_block: AsOfBlock,
          }),
          ...errors(400, 503),
        },
      },
    },
    async (request, reply) => {
      const chain = requireChain(deps.chain);
      const page = pageOf(request.query);
      const name = request.query.model ?? null;
      const asOf = await asOfBlock();

      // One statement, so the fee, the page of models and their entries are one
      // snapshot: a model is paged in only with an entry, and arrives with all of
      // them. The fee row is joined to the page, so it comes back on an empty one.
      const [consent, { rows }] = await Promise.all([
        viewRead("config_read", () => paramsOf(chain).syncConsent()),
        deps.db.query<EntryRow>(
          `WITH entries AS (
             SELECT a.model_id, a.provider_id, e.url AS endpoint, a.rate_in, a.rate_out,
                    ${CACHED_RATE_SQL} AS rate_in_cached
               FROM asks_chain a
               JOIN providers p ON p.provider_id = a.provider_id
               JOIN provider_endpoints e ON e.provider_id = a.provider_id
               LEFT JOIN quotes_live q ON q.provider_id = a.provider_id
              WHERE a.sla = 0 AND p.listed
           ), page AS (
             SELECT m.model_id, m.name, ${LIMIT_COLUMNS}
               FROM models m
              WHERE m.enabled AND ($1::text IS NULL OR m.name = $1)
                AND EXISTS (SELECT 1 FROM entries x WHERE x.model_id = m.model_id)
              ORDER BY m.name, m.model_id
              LIMIT $2 OFFSET $3
           ), listed AS (
             SELECT page.*, x.provider_id, x.endpoint, x.rate_in, x.rate_out, x.rate_in_cached
               FROM page JOIN entries x ON x.model_id = page.model_id
           )
           SELECT f.fee_bps, listed.*
             FROM (SELECT (SELECT fee_bps FROM chain_fees) AS fee_bps) f
             LEFT JOIN listed ON TRUE
            ORDER BY listed.name, listed.model_id, listed.rate_in + listed.rate_out, listed.provider_id`,
          [name, page.limit, page.offset],
        ),
      ]);

      const feeBps = rows[0]?.fee_bps ?? null;
      if (feeBps === null) {
        // The index has not reached the registry's first `FeesChanged`: a replay
        // still under way, or a database indexed before this table existed and
        // not yet seeded. Never read from the chain instead.
        throw new ApiError(503, "not_ready", "the index holds no fee yet");
      }
      const signing = {
        chain_id: addresses.chainId,
        contracts: {
          job_registry: addresses.jobRegistry,
          provider_registry: addresses.providerRegistry,
          ask_registry: addresses.askRegistry,
          usdc: addresses.usdc,
        },
        decimals,
        token_domain: addresses.tokenDomain,
        fee_bps: Number(feeBps),
        sync_consent_secs: Number(consent),
      };

      // Rows arrive grouped by model, in page order.
      const models: Entry[][] = [];
      for (const row of rows) {
        if (row.model_id === null) continue;
        const last = models.at(-1);
        if (last !== undefined && last[0]!.model_id === row.model_id) last.push(row);
        else models.push([row]);
      }

      return {
        chain: signing,
        // The chain object is the part of the body no row carries, so the page
        // is charged it on top of the envelope (R60).
        models: budgeted(
          models,
          page,
          reply,
          (entries) => {
            const head = entries[0]!;
            return {
              model: head.name,
              model_id: head.model_id,
              ...limitsOf(head),
              providers: entries.map((entry) => ({
                provider_id: entry.provider_id,
                endpoint: entry.endpoint,
                rate_in: formatUsd(entry.rate_in, decimals),
                rate_in_cached: formatUsd(entry.rate_in_cached, decimals),
                rate_out: formatUsd(entry.rate_out, decimals),
              })),
            };
          },
          Buffer.byteLength(toJsonText(signing)),
        ),
        as_of_block: asOf,
      };
    },
  );
}
