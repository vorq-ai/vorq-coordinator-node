import type { FastifyReply } from "fastify";
import { Type } from "typebox";
import type { Db } from "../../db/db.js";
import type { App } from "../deps.js";
import { ApiError } from "../errors.js";
import { budgeted, pageOf, Paging, type Page } from "../paging.js";
import { AsOfBlock, errors, HexOut, Int, Nullable } from "../schemas/common.js";
import { jsonb } from "../wire.js";

/** The allowlist and the model catalog: two small, curation-written listings. */

/**
 * A model's limits, as `/v1/models` and `/v1/sync/models` both serve them. Not
 * on chain: an operator sets them on the `models` row, and each is `null` until
 * set.
 */
export const ModelLimits = {
  context_length: Nullable(Int("The most tokens one request may carry, input and output together.")),
  max_output_tokens: Nullable(Int("The most output tokens one request may produce.")),
  input_modalities: Nullable(
    Type.Array(Type.String(), { description: "What a request may carry, such as `text` and `image`." }),
  ),
  supported_parameters: Nullable(
    Type.Array(Type.String(), { description: "The request parameters the model honours, such as `tools`." }),
  ),
};

/** The {@link ModelLimits} columns of `models`, as a select list. */
export const LIMIT_COLUMNS = "context_length, max_output_tokens, input_modalities, supported_parameters";

export interface LimitRow {
  context_length: bigint | null;
  max_output_tokens: bigint | null;
  input_modalities: string[] | null;
  supported_parameters: string[] | null;
}

export const limitsOf = (row: LimitRow) => ({
  context_length: row.context_length,
  max_output_tokens: row.max_output_tokens,
  input_modalities: row.input_modalities,
  supported_parameters: row.supported_parameters,
});

/** A model name this catalog does not carry, as the catalog and the market probe refuse it. */
export const modelNotFound = (name: string): ApiError =>
  new ApiError(404, "invalid_request", `No such model: ${name}`, null, "model_not_found");

type ModelRow = { model_id: bigint; name: string; enabled: boolean } & LimitRow;

const Model = Type.Object({
  id: Type.String({ description: "The model name, org-qualified." }),
  object: Type.Literal("model"),
  owned_by: Type.Literal("vorq"),
  vorq: Type.Object({
    model_id: Int("The on-chain id an order names."),
    enabled: Type.Boolean({ description: "`false` for a retired model: never orderable, and absent from the `/v1/models` listing." }),
    ...ModelLimits,
  }),
});

const ModelList = Type.Object({
  object: Type.Literal("list"),
  data: Type.Array(Model),
  as_of_block: AsOfBlock,
});

export function catalogRoutes(
  gated: App,
  db: Db,
  asOfBlock: () => Promise<bigint | null>,
): void {
  // Raw from the index, and unsigned: no signing key exists in this node. The
  // emulator's EIP-191 envelope is retired because the chain is the authority
  // — a signature here would only attest that the node read it correctly.
  gated.get(
    "/evm/allowlist",
    {
      schema: {
        tags: ["catalog"],
        summary: "List allowlist entries",
        description: "A revoked entry is a tombstone with `status: 2`, never a deletion.",
        querystring: Type.Object(Paging),
        response: {
          200: Type.Object({
            entries: Type.Array(
              Type.Object({ key: HexOut(), status: Type.Integer(), entry: Type.Unknown() }),
            ),
            as_of_block: AsOfBlock,
          }),
          ...errors(400, 503),
        },
      },
    },
    async (request, reply) => {
    const page = pageOf(request.query);
    const asOf = await asOfBlock();
    const { rows } = await db.query<{ key: Buffer; status: number; entry: string }>(
      "SELECT key, status, entry::text AS entry FROM allowlist ORDER BY key LIMIT $1 OFFSET $2",
      [page.limit, page.offset],
    );
    return {
      // A revoked entry is a tombstone with `status: 2`, never a deletion —
      // that is how a client tells "revoked" from "never listed".
      entries: budgeted(rows, page, reply, (row) => ({
        key: row.key,
        status: row.status,
        entry: jsonb(row.entry),
      })),
      as_of_block: asOf,
    };
    },
  );

  // One handler on two paths, one filter apart. `/evm/models` is the index as
  // it stands, disabled rows included: a daemon binds its config against it and
  // a job row's `model_id` has to resolve to a name long after the model was
  // retired. `/v1/models` keeps the emulator's OpenAI shape (R27) and lists only
  // what can be ordered — a client picking a model off it must not be handed
  // one the post door refuses.
  const models = async (page: Page, reply: FastifyReply, orderable: boolean) => {
    const asOf = await asOfBlock();
    const { rows } = await db.query<ModelRow>(
      `SELECT model_id, name, enabled, ${LIMIT_COLUMNS} FROM models${orderable ? " WHERE enabled" : ""}
       ORDER BY model_id DESC LIMIT $1 OFFSET $2`,
      [page.limit, page.offset],
    );
    return {
      object: "list",
      data: budgeted(rows, page, reply, (row) => ({
        id: row.name,
        object: "model",
        owned_by: "vorq",
        vorq: { model_id: row.model_id, enabled: row.enabled, ...limitsOf(row) },
      })),
      as_of_block: asOf,
    };
  };

  const listing = (path: string, summary: string, description: string, orderable: boolean) =>
    gated.get(
      path,
      {
        schema: {
          tags: ["catalog"],
          summary,
          description,
          querystring: Type.Object(Paging),
          response: { 200: ModelList, ...errors(400, 503) },
        },
      },
      async (request, reply) => models(pageOf(request.query), reply, orderable),
    );
  listing("/evm/models", "List models", "Every registered model, disabled ones included.", false);
  listing(
    "/v1/models",
    "List models (OpenAI shape)",
    "Enabled models only. A disabled model is still served by name on `/v1/models/{name}` and listed on `/evm/models`.",
    true,
  );

  // `client.models.retrieve(name)`. A **wildcard**, not `/:name`, because a model name is
  // org-qualified — `org/model:fp8` — so the value spans path segments however the caller
  // spells it. Percent-encoded or not, the wildcard hands back the rest of the path and the
  // decode below normalises the two spellings onto the one name the catalog stores.
  //
  // A disabled model is served here though the listing hides it: a client holding the name
  // needs to learn that it is retired, and a 404 says only that the name is unknown.
  gated.get(
    "/v1/models/*",
    {
      // The router's wildcard, spelled as the one path parameter it is.
      config: {
        swaggerTransform: ({ schema, url }) => ({
          schema: { ...schema, params: Type.Object({ name: Type.String({ description: "The model name, org-qualified." }) }) },
          url: url.replace("*", ":name"),
        }),
      },
      schema: {
        tags: ["catalog"],
        summary: "Read one model",
        description: "`client.models.retrieve(name)`. The name may span path segments, encoded or not.",
        params: Type.Object({ "*": Type.String({ description: "The model name." }) }),
        response: {
          200: Type.Object({ ...Model.properties, as_of_block: AsOfBlock }),
          ...errors(404, 503),
        },
      },
    },
    async (request) => {
    const raw = request.params["*"];
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {
      // A malformed escape is not a name this catalog can carry; fall through to the 404
      // below rather than answering 400 for what is, to a caller, an unknown model.
    }
    const asOf = await asOfBlock();
    const { rows } = await db.query<ModelRow>(
      `SELECT model_id, name, enabled, ${LIMIT_COLUMNS} FROM models WHERE name = $1`,
      [name],
    );
    const row = rows[0];
    if (!row) throw modelNotFound(name);
    return {
      id: row.name,
      object: "model",
      owned_by: "vorq",
      vorq: { model_id: row.model_id, enabled: row.enabled, ...limitsOf(row) },
      as_of_block: asOf,
    };
    },
  );
}
