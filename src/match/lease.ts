import type { Queryable } from "../db/db.js";
import { HELD } from "./held.js";

/**
 * The provider poll's side of the matcher: a work queue with a visibility
 * timeout, where the worker states its own acceptance criteria on each receive.
 *
 * A provider that polls `POST /evm/poll` with a model's `free: N` is handed the
 * N oldest open jobs of that model that nobody currently holds, that it may
 * claim (open, or designated to it), and that pass the filters it sent — its
 * floors, and the node's own orphan clause — for `MATCH_LEASE_MS`. Only that
 * provider sees those jobs on its poll; if it has not claimed by the time the
 * lease lapses, the next poller takes them. A dead or declining provider
 * therefore costs a job one lease window and nothing else.
 *
 * Advisory throughout. The chain accepts the first valid `claim` whoever sends
 * it, so a lease is a recommendation the contract never sees.
 *
 * Multi-process safe by construction: the selection is `FOR UPDATE SKIP
 * LOCKED`, so two nodes on one database consider disjoint rows, and the lease
 * is inserted `ON CONFLICT DO NOTHING`, so a job can never hold two — whoever
 * wrote first keeps it.
 *
 * An owner that requested its withdrawal (`owner_exits`) can be claimed by
 * nobody — `claim` reverts `OwnerExiting` — so its held orders are ended as
 * cancelled here rather than leased, and no provider retries them.
 */
export interface LeaseOffer {
  /** Slots the caller can start now on this offer. Leases it already holds on it count against it. */
  free: bigint;
  /** The book read's own WHERE clause — `OPEN`, the model, the floors, the orphan clause. */
  filter: string;
  params: unknown[];
}

export interface LeaseRequest {
  providerId: bigint;
  /** The most new leases this call writes over every offer. */
  free: bigint;
  /** The most jobs one answer shows; what the offers already hold counts against it. */
  page: number;
  leaseMs: number;
  /** Served in order until `free` is spent. */
  offers: LeaseOffer[];
}

/** How many new leases the call wrote. */
export async function leaseOpenJobs(tx: Queryable, request: LeaseRequest): Promise<number> {
  const me = request.providerId.toString();

  // Lapsed leases go first, so a job somebody sat on is offered again.
  await tx.query("DELETE FROM job_leases WHERE expires_at <= now()");

  await tx.query(
    `WITH ended AS (
       UPDATE jobs SET state = 3, ended_because = 2
        WHERE state = 0 AND ${HELD} AND owner IN (SELECT owner FROM owner_exits)
        RETURNING job_id
     )
     DELETE FROM job_leases WHERE job_id IN (SELECT job_id FROM ended)`,
  );

  // What the caller still holds on this book counts against `free`: a daemon
  // that polls twice before claiming is not handed twice its slots.
  const held: bigint[] = [];
  for (const offer of request.offers) {
    const { rows } = await tx.query<{ n: bigint }>(
      `SELECT count(*) AS n FROM jobs WHERE ${offer.filter}
          AND job_id IN (SELECT job_id FROM job_leases
                          WHERE provider_id = $${offer.params.length + 1}::bigint AND expires_at > now())`,
      [...offer.params, me],
    );
    held.push(rows[0]?.n ?? 0n);
  }

  // At most `free` new leases per call, and no more than the answer's page still has room to show.
  const room = BigInt(request.page) - held.reduce((sum, n) => sum + n, 0n);
  let budget = request.free < room ? request.free : room;
  let leased = 0;

  for (const [i, offer] of request.offers.entries()) {
    if (budget <= 0n) break;
    const base = offer.params.length;
    const want = offer.free - (held[i] as bigint);
    const take = want < budget ? want : budget;
    if (take <= 0n) continue;

    const { rowCount } = await tx.query(
      `WITH picked AS (
         SELECT job_id FROM jobs
          WHERE ${offer.filter}
            AND designated IN (0, $${base + 1}::bigint)
            AND NOT EXISTS (
              SELECT 1 FROM job_leases l WHERE l.job_id = jobs.job_id AND l.expires_at > now())
          ORDER BY posted_block, job_id
          LIMIT $${base + 2}::bigint
          FOR UPDATE SKIP LOCKED
       )
       INSERT INTO job_leases (job_id, provider_id, offered_at, expires_at)
       SELECT job_id, $${base + 1}::bigint, now(), now() + ($${base + 3}::bigint * interval '1 millisecond')
         FROM picked
       ON CONFLICT (job_id) DO NOTHING`,
      [...offer.params, me, take.toString(), request.leaseMs],
    );
    leased += rowCount ?? 0;
    budget -= BigInt(rowCount ?? 0);
  }
  return leased;
}
