import { Type, type Static } from "typebox";
import type { Hex } from "viem";
import { ApiError } from "../api/errors.js";
import { bodyAjv, validationFailure } from "../api/schemas/ajv.js";
import { Usd } from "../api/schemas/common.js";
import type { Chain } from "../chain/client.js";
import { verifyOwnerSig } from "../chain/owner-sig.js";
import type { Address, Addresses } from "../config.js";
import { assertCommitment, assertSameCommitment, ContainerError } from "../container.js";
import {
  capOf,
  CapOverflowError,
  feeOf,
  MAX_EXPIRY_SECONDS,
  MAX_SLA_SECONDS,
  orderTypedData,
  type Terms,
} from "../orders.js";
import type { Queryable } from "../db/db.js";
import { findUpload } from "../api/routes/files.js";
import {
  parseAmount,
  parseContent,
  parseOrder,
  Submission,
  type Content,
} from "../submission.js";

/**
 * A line: a complete submission — `amount` required, because a line is never a
 * challenge — plus OpenAI's optional per-line `url`.
 */
const Line = Type.Object({
  ...Submission.properties,
  amount: Usd({ description: "What this line's claim locks from the prepaid balance, in USD." }),
  url: Type.Optional(Type.String()),
});
const validLine = bodyAjv.compile<Static<typeof Line>>(Line);

/**
 * One input-file line, admitted or skipped.
 *
 * ## A line is a `POST /v1/jobs` body
 *
 * The same nine signed members, the same `container` / `container_cid` pair, the
 * same `amount` — parsed by the same {@link parseOrder} and
 * {@link parseContent}, because a batch line **is** a single-job submission that
 * happens to arrive fifty thousand at a time. Nothing about a line is
 * batch-shaped except the file it sits on.
 *
 * That is a deliberate departure from the recovered shape doc, which spelled the
 * container under an `input` key inherited from the retired `{enc, ciphertext}`
 * wire form. One name for one field: the client SDK builds a line with the code
 * that builds a submission, and this node reads it with the code that reads one.
 *
 * `custom_id` is **not on the line**. It is the caller's own text, it travels
 * sealed inside the container, and it comes back inside the sealed result — so it
 * never reaches this node in the clear and there is nothing here to parse.
 *
 * ## Skip, never refuse
 *
 * Every refusal below produces a {@link LineSkip} rather than an error, and the
 * batch continues. That is the `AskRegistry.setAsks` rule, and at a 50 000-line
 * cap it is the only coherent choice: an
 * all-or-nothing create would throw away 49 999 good lines — and the ~8 minutes of
 * pinning already spent on them — for one line with a typo. The skip's `code` is
 * what the error-file row for that line carries.
 *
 * ## Almost everything here is free
 *
 * No store: admission is the set of checks that cost no store round trip,
 * which is what lets 50 000 of them run before a single object is filed. Two
 * exceptions: a line that references its container by cid costs one indexed
 * `files` read, and the order signature costs the owner's code read — one per
 * owner per block — plus, for a contract wallet, its `isValidSignature` call,
 * exactly as `claim` will check it. The checks that are
 * not a line's own — is this model in the catalog, does this `job_id` repeat, can
 * the owner's balance cover it — are the worker's, and it makes them in bulk.
 *
 * ## A referenced upload has 300 seconds to be taken up
 *
 * An upload nobody has attached is deleted 300 s after it is made, and the
 * attach for a line's `container_cid` happens when the **worker** reaches that
 * line — not when the batch is created. So a client uploads its containers
 * immediately before creating the batch, and keeps a batch of them small enough
 * that the worker reaches its last line inside that window; anything older is
 * skipped `unknown_container`, whichever door it was uploaded through.
 */

/** What the worker needs from the batch to judge a line, read once per batch. */
export interface LineContext {
  /** Reads the `files` row behind a line's `container_cid`. */
  db: Queryable;
  /** The batch's own endpoint. A line naming a different one is a mistake worth saying. */
  endpoint: string;
  /**
   * The batch's owner, and the only account whose uploads its lines may name.
   *
   * A line's `owner` is the order's signer and is not necessarily this — a batch
   * may carry orders signed by several wallets — but the file a line references
   * is scoped to whoever created the batch, because that is the session the
   * upload was made under.
   */
  owner: Buffer;
  /** The deployment a line's order signature is verified against. */
  addresses: Addresses;
  /** Where an owner's code and its ERC-1271 answer are read, as `claim` will read them. */
  chain: Chain;
  /** Unix seconds, taken once for the whole file so lines are judged against one instant. */
  now: bigint;
  /** `JobRegistry.gasFee()`, read once per batch — every line's amount must include it. */
  gasFee: bigint;
  /** `JobRegistry.feeBps()`, read once per batch — the fee every line's amount must also include. */
  feeBps: number;
}

/** An admitted line: everything the pin and the held row need, and nothing else. */
export interface AdmittedLine {
  terms: Terms;
  owner: Address;
  jobId: Hex;
  signature: Hex;
  /** What this line's claim locks from `owner`'s balance: `cap + feeCap + gasFee`. */
  amount: bigint;
  /**
   * The sealed container, inline or by name. Inline bytes are filed as-is and
   * the name the store mints is this line's `task_cid`; a cid **is** that
   * `task_cid` already.
   */
  content: Content;
}

/** Why a line never became a job. `code` is what its error-file row carries. */
export interface LineSkip {
  code: string;
  message: string;
}

export type LineVerdict = { ok: true; line: AdmittedLine } | { ok: false; skip: LineSkip };

const skip = (code: string, message: string): LineVerdict => ({ ok: false, skip: { code, message } });

/**
 * Parse and check one line.
 *
 * The order of the checks is the order of their cost: the JSON parse, then the
 * widths, then the commitment, then the clock, then the owner signature. A line
 * that fails cheaply never pays for the rest. The commitment sits where it
 * does because inline it is two keccaks — cheaper than a recovery — and a line
 * that references an upload has to be read before anything about it is known.
 */
export async function admitLine(raw: string, ctx: LineContext): Promise<LineVerdict> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Its own code, distinct from `invalid_line`: "this is not JSON" and "this
    // JSON is not an order" are different mistakes with different fixes, and a
    // client reading its error file should not have to guess which it made.
    return skip("invalid_json", "the line is not valid JSON");
  }

  try {
    // The `POST /v1/jobs` body schema, so a line is refused exactly as the door
    // would refuse it — same field, same message, same code.
    if (!validLine(parsed)) throw validationFailure(validLine.errors ?? [], "line");
    const body = parsed;

    // OpenAI's own per-line field, and optional here. When a line names one it
    // has to be the batch's — a file assembled from two batches is the mistake
    // this catches, and it costs one comparison.
    const { url } = body;
    if (url !== undefined) {
      if (url !== ctx.endpoint) {
        return skip(
          "endpoint_mismatch",
          `the line names url ${url}, and this batch is for ${ctx.endpoint}`,
        );
      }
    }

    const { terms, owner, jobId, signature } = parseOrder(body, ctx.addresses.decimals);

    const content = parseContent(body);
    if (content === null) {
      return skip(
        "container_required",
        "the line carries neither container nor container_cid: this node files the bytes and " +
          "puts the name it mints into order.taskCid, so a line without them cannot be posted",
      );
    }

    // The one check no other party can make: no contract sees a container, and an
    // order over bytes that miss their commitment can never be worked. Inline, that
    // is two keccaks over bytes this process already holds; by cid it is the
    // commitment `POST /v1/files` computed while the upload streamed past.
    //
    // A cid that names no upload of this batch owner's is a **skip**, never a
    // refusal of the batch: one line referencing a file that expired must not
    // cost the other 49 999.
    if (content.kind === "inline") {
      try {
        assertCommitment(content.bytes, terms.c);
      } catch (error) {
        if (!(error instanceof ContainerError)) throw error;
        return skip(error.fault, error.message);
      }
    } else {
      const upload = await findUpload(ctx.db, {
        cid: content.cid,
        owner: ctx.owner,
        purpose: "input",
      });
      if (upload === null) {
        return skip(
          "unknown_container",
          `container_cid names no upload with purpose 'input' for this batch's owner: ${content.cid}`,
        );
      }
      try {
        assertSameCommitment(`0x${(upload.commitment ?? Buffer.alloc(0)).toString("hex")}`, terms.c);
      } catch (error) {
        if (!(error instanceof ContainerError)) throw error;
        return skip(error.fault, error.message);
      }
    }

    // The contract's own two bounds, checked here so no line is held that no
    // claim could land. Separate codes because the remedies are opposite — one
    // line needs a later expiry, the other an earlier one.
    if (terms.expiresAt <= ctx.now) {
      return skip("order_expired", "expires_at is in the past");
    }
    if (terms.expiresAt > ctx.now + MAX_EXPIRY_SECONDS) {
      return skip("expiry_too_far", `expires_at is past now+${MAX_EXPIRY_SECONDS}`);
    }
    if (terms.slaSecs > MAX_SLA_SECONDS) {
      return skip("sla_too_long", `sla_secs is past ${MAX_SLA_SECONDS}`);
    }

    let cap: bigint;
    try {
      cap = capOf(terms);
    } catch (error) {
      if (!(error instanceof CapOverflowError)) throw error;
      return skip("cap_overflow", error.message);
    }

    const amount = parseAmount(body, ctx.addresses.decimals);

    // **`!==`, exactly as `POST /v1/jobs` compares.** The claim locks exactly
    // `cap + feeCap + gasFee`, so a line stating any other amount is one the
    // client did not price, whichever way it is wrong.
    const due = cap + feeOf(cap, ctx.feeBps) + ctx.gasFee;
    if (amount !== due) {
      return skip(
        "insufficient_payment",
        `amount is ${amount} and this line's claim will lock exactly ${due}`,
      );
    }

    const typed = orderTypedData(ctx.addresses.chainId, ctx.addresses.jobRegistry, owner, terms);
    if (!(await verifyOwnerSig(ctx.chain, owner, typed, signature))) {
      return skip("invalid_order_signature", "signature is not owner's over this order");
    }

    return { ok: true, line: { terms, owner, jobId, signature, amount, content } };
  } catch (error) {
    // The schema's refusal and `parseOrder`'s — a missing member, a value past
    // its chain width, a malformed signature, a `job_id` that is not the order's.
    // They are written for an HTTP door and answer with an `ApiError`; here that
    // is one skipped line, and the door's own message is the best description of
    // the fault there is.
    // A 5xx is this node failing to read the chain, not the line's fault: it
    // propagates, and the batch stays `validating` for the next pass.
    if (error instanceof ApiError && error.status < 500) return skip(error.code ?? "invalid_line", error.message);
    throw error;
  }
}
