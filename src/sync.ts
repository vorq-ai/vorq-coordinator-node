import { encodeAbiParameters, getAbiItem, getAddress, keccak256, type Hex } from "viem";
import { jobRegistryAbi } from "./abi/jobRegistry.js";
import type { Queryable } from "./db/db.js";
import { capOf, feeOf, lockOf, RATE_SCALE } from "./orders.js";

/**
 * The sync tier's ledger arithmetic: what a hold locks, what a charge costs,
 * and what a wallet's sync calls still reserve.
 *
 * A sync call puts nothing on chain. A provider asks this node to lock the
 * call's ceiling out of the caller's balance, later reports the usage, and the
 * node keeps `charge + fee` reserved until the settlement keeper's batch has
 * settled on chain — not merely been proposed. Every figure here is `JobRegistry`'s own rule restated, so a
 * sync call costs what the same call would have cost as a job.
 */

/** The terms a hold is priced on: the provider's sync ask and the caller's ceilings. */
export interface HoldTerms {
  rateIn: bigint;
  rateOut: bigint;
  unitsIn: bigint;
  unitsOut: bigint;
}

/**
 * What a hold locks: `cap + cap × feeBps / 10000`, floored — `_locked(cap, 0)`
 * over `_atomicCharge`'s cap. No gas fee: a sync call relays nothing.
 */
export const holdLock = (terms: HoldTerms, feeBps: number): bigint => lockOf(terms, feeBps, 0n);

/** The usage a provider reports. `rateInCached` `null` lists no discount: cached input at `rateIn`. */
export interface Usage {
  promptTok: bigint;
  cachedTok: bigint;
  completionTok: bigint;
  rateInCached: bigint | null;
}

export interface Charge {
  charge: bigint;
  fee: bigint;
  /** `lock − charge − fee`: what the hold stops reserving. */
  released: bigint;
  /** The usage as billed, clamped to the hold's terms. */
  billed: { promptTok: bigint; cachedTok: bigint; completionTok: bigint; rateInCached: bigint };
}

/**
 * A charge, priced by `JobRegistry._settleBooks`:
 *
 *   * the counts clamp to the terms — `promptTok ≤ unitsIn`, `cachedTok ≤ promptTok`,
 *     `completionTok ≤ unitsOut` — and `rateInCached ≤ rateIn`;
 *   * `metered = max(1, ceilDiv(rateIn·(prompt − cached) + rateInCached·cached + rateOut·completion, RATE_SCALE))`;
 *   * `charge = min(metered, cap)`, `fee = charge × feeBps / 10000`, floored.
 *
 * Two departures, both pinned by the sync interface: all-zero counts charge 0
 * (an upstream failure with no usage block bills nothing, where `_scaled`'s
 * floor would bill one atomic unit), and the fee is held to `lock − charge`, so
 * a `feeBps` raised between the lock and the charge cannot bill past the lock.
 */
export function chargeOf(terms: HoldTerms, lock: bigint, usage: Usage, feeBps: number): Charge {
  const promptTok = usage.promptTok > terms.unitsIn ? terms.unitsIn : usage.promptTok;
  const cachedTok = usage.cachedTok > promptTok ? promptTok : usage.cachedTok;
  const completionTok = usage.completionTok > terms.unitsOut ? terms.unitsOut : usage.completionTok;
  const listed = usage.rateInCached ?? terms.rateIn;
  const rateInCached = listed > terms.rateIn ? terms.rateIn : listed;
  const billed = { promptTok, cachedTok, completionTok, rateInCached };

  if (usage.promptTok === 0n && usage.cachedTok === 0n && usage.completionTok === 0n) {
    return { charge: 0n, fee: 0n, released: lock, billed };
  }
  const raw =
    terms.rateIn * (promptTok - cachedTok) + rateInCached * cachedTok + terms.rateOut * completionTok;
  const ceiling = (raw + RATE_SCALE - 1n) / RATE_SCALE;
  const metered = ceiling === 0n ? 1n : ceiling;
  const cap = capOf(terms);
  const charge = metered > cap ? cap : metered;
  const fee = feeOf(charge, feeBps);
  const held = fee > lock - charge ? lock - charge : fee;
  return { charge, fee: held, released: lock - charge - held, billed };
}

/**
 * What an owner's sync calls reserve: each open, unexpired lock, and each
 * charge's `charge + fee` until its batch lands.
 *
 * "Landed" is `batch_seq ≤ landedSeq`, where `landedSeq` is `JobRegistry.syncSeq`
 * read at the same block as the balance. `syncSeq` moves at `settleSync` only, so
 * a batch that is proposed and waiting out `syncDelay` still reserves: a landed
 * batch's debit is already out of that balance, so counting its charges as well
 * would take them twice. Settled rows (`state = 2`) count by the same rule: the
 * index may mark a batch settled after the balance was read, and that balance is
 * still from before its debit.
 */
export async function syncReserved(db: Queryable, owner: Buffer, now: bigint, landedSeq: bigint): Promise<bigint> {
  const { rows } = await db.query<{ reserved: bigint }>(
    `SELECT COALESCE(sum(CASE WHEN state = 0 THEN lock ELSE charge + fee END), 0) AS reserved
       FROM sync_holds
      WHERE owner = $1
        AND ((state = 0 AND expires_at > $2)
          OR (state IN (1, 2) AND (batch_seq IS NULL OR batch_seq > $3)))`,
    [owner, now.toString(), landedSeq.toString()],
  );
  return BigInt(rows[0]?.reserved ?? 0n);
}

/** One owner's line in a batch: `Σ (charge + fee)` of its charged holds there. */
export interface SyncLine {
  owner: Buffer;
  amount: bigint;
}

/** One `settleSync` batch, netted: one debit per owner, one credit per provider. */
export interface SyncBatch {
  seq: bigint;
  /** Each owner's line; each needs a proof at `proposeSync`. Ascending by owner bytes. */
  debits: SyncLine[];
  /** Ascending by provider id. */
  credits: { providerId: bigint; amount: bigint }[];
  /** `Σ debits − Σ credits`: the protocol fees. */
  fee: bigint;
}

/** {@link readBatch}, and the write-off its written-off rows (state 3) carry; `null` when there are none. */
export interface NettedBatch {
  batch: SyncBatch;
  writeOff: WriteOff | null;
}

/**
 * The batch whose charged holds carry `batch_seq = seq`, netted; `null` when it
 * has none, or when the index has marked it settled. A pure function of those
 * rows, so a batch read again — to re-send one whose transaction was lost — is
 * the same calldata. Every line is `Σ (charge + fee)` and every credit
 * `Σ charge`, so `Σ debits = Σ credits + fee` by construction.
 *
 * A written-off owner ({@link writeOffOwners}) has no line, and its charges
 * are borne as {@link writeOffShort} has a short owner's: out of the batch's
 * fees first, then cut pro rata from the providers that served it, so
 * `Σ credits ≤ Σ debits` still holds. A credit cut to zero is left out.
 */
export async function readNetted(db: Queryable, seq: bigint): Promise<NettedBatch | null> {
  const { rows } = await db.query<{ owner: Buffer; provider_id: bigint; state: number; charge: bigint; fee: bigint }>(
    `SELECT owner, provider_id, state, sum(charge) AS charge, sum(fee) AS fee FROM sync_holds
      WHERE batch_seq = $1 AND state IN (1, 2, 3)
      GROUP BY owner, provider_id, state ORDER BY owner, provider_id`,
    [seq.toString()],
  );
  if (rows.length === 0 || rows.some((row) => row.state === 2)) return null;
  const key = (owner: Buffer) => owner.toString("hex");
  const lines: SyncLine[] = [];
  const credited = new Map<bigint, bigint>();
  const written = new Set<string>();
  const charges = rows.map((row) => {
    const owner = key(row.owner);
    const charge = BigInt(row.charge);
    const last = lines.at(-1);
    if (last !== undefined && key(last.owner) === owner) last.amount += charge + BigInt(row.fee);
    else lines.push({ owner: row.owner, amount: charge + BigInt(row.fee) });
    const providerId = BigInt(row.provider_id);
    credited.set(providerId, (credited.get(providerId) ?? 0n) + charge);
    if (row.state === 3) written.add(owner);
    return { owner: row.owner, providerId, charge };
  });
  const credits = [...credited.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([providerId, amount]) => ({ providerId, amount }));
  const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
  const fee = sum(lines.map((line) => line.amount)) - sum(credits.map((credit) => credit.amount));
  const full: SyncBatch = { seq, debits: lines, credits, fee };
  if (written.size === 0) return { batch: full, writeOff: null };

  const debitable = new Map(lines.map((line) => [key(line.owner), written.has(key(line.owner)) ? 0n : line.amount]));
  const off = writeOffShort(full, debitable, charges, "no_proof")!;
  const debits = off.batch.debits.filter((line) => !written.has(key(line.owner)));
  const kept = off.batch.credits.filter((credit) => credit.amount > 0n);
  return {
    batch: {
      seq,
      debits,
      credits: kept,
      fee: sum(debits.map((line) => line.amount)) - sum(kept.map((credit) => credit.amount)),
    },
    writeOff: off.writeOff,
  };
}

/** {@link readNetted}'s batch. */
export async function readBatch(db: Queryable, seq: bigint): Promise<SyncBatch | null> {
  return (await readNetted(db, seq))?.batch ?? null;
}

/** A stored `SyncCall` signature, as `proposeSync` takes it. */
export interface SyncProof {
  provider: bigint;
  cap: bigint;
  expiry: bigint;
  nonce: Buffer;
  sig: Buffer;
  /** The wallet's `SyncKey` signature when a session key signed the call. */
  keySig: Buffer | null;
}

/**
 * Each owner's stored signature with the latest expiry in `[minExpiry,
 * maxExpiry]`, across all its rows — not only one batch's — so a fresh call's
 * signature covers older charges. An owner with only signatures past
 * `maxExpiry` (a signer's clock ahead of the chain's) still gets one, so the
 * proposal waits for the chain rather than writing the owner off. Keyed by
 * owner hex; an owner with none at or after `minExpiry` is absent.
 */
export async function proofsFor(
  db: Queryable,
  owners: readonly Buffer[],
  minExpiry: bigint,
  maxExpiry: bigint,
): Promise<Map<string, SyncProof>> {
  if (owners.length === 0) return new Map();
  const { rows } = await db.query<{
    owner: Buffer;
    provider_id: bigint;
    cap: bigint;
    expiry: bigint;
    nonce: Buffer;
    sig: Buffer;
    key_sig: Buffer | null;
  }>(
    `SELECT DISTINCT ON (owner) owner, provider_id, cap, expiry, nonce, sig, key_sig FROM sync_holds
      WHERE owner = ANY($1) AND expiry >= $2
      ORDER BY owner, (expiry <= $3) DESC, expiry DESC, id`,
    [owners, minExpiry.toString(), maxExpiry.toString()],
  );
  return new Map(
    rows.map((row) => [
      row.owner.toString("hex"),
      {
        provider: BigInt(row.provider_id),
        cap: BigInt(row.cap),
        expiry: BigInt(row.expiry),
        nonce: row.nonce,
        sig: row.sig,
        keySig: row.key_sig,
      },
    ]),
  );
}

/**
 * Moves `owners`' charged rows of batch `seq` to written off (state 3): no
 * proof of theirs would outlive the proposal, so the batch cannot debit them.
 * Stored rather than decided at send time, so every later read of the batch —
 * the alarm's included — builds the same hash. The nonces stay, so their
 * payments are still refused as replays.
 */
export async function writeOffOwners(db: Queryable, seq: bigint, owners: readonly Buffer[]): Promise<void> {
  await db.query("UPDATE sync_holds SET state = 3 WHERE batch_seq = $1 AND state = 1 AND owner = ANY($2)", [
    seq.toString(),
    owners,
  ]);
}

/**
 * Stamps the next batch: every charged, non-zero, unbatched hold of the first
 * `maxOwners` owners (by owner bytes) gets `batch_seq = seq`. One owner's holds
 * are never split across batches, so each owner has one debit per batch.
 * Zero charges are never stamped: they settle nothing. Returns how many owners
 * the batch debits: `maxOwners` when more may be waiting.
 *
 * Throws, stamping nothing, when any row in any state already carries
 * `batch_seq ≥ seq`: `seq` came from a `syncSeq` read behind the ledger — a
 * batch the index has settled and the read has not caught up to — and stamping
 * under it would strand the rows below a seq that has already landed. Checked
 * in the same statement as the stamp, so no row is stamped in between.
 */
export async function stampBatch(db: Queryable, seq: bigint, maxOwners: number): Promise<number> {
  const { rows } = await db.query<{ behind: boolean; stamped: bigint }>(
    `WITH ahead AS (SELECT EXISTS (SELECT 1 FROM sync_holds WHERE batch_seq >= $1) AS behind),
          stamped AS (
            UPDATE sync_holds SET batch_seq = $1
             WHERE NOT (SELECT behind FROM ahead)
               AND state = 1 AND batch_seq IS NULL AND charge > 0
               AND owner IN (SELECT DISTINCT owner FROM sync_holds
                              WHERE state = 1 AND batch_seq IS NULL AND charge > 0
                              ORDER BY owner LIMIT $2)
            RETURNING owner)
     SELECT (SELECT behind FROM ahead) AS behind, (SELECT count(DISTINCT owner) FROM stamped) AS stamped`,
    [seq.toString(), maxOwners],
  );
  if (rows[0]!.behind) {
    throw new Error(
      `the chain's syncSeq read (${seq - 1n}) is behind the ledger: a batch at or above ${seq} is ` +
        "already stamped, so nothing is stamped until the read catches up",
    );
  }
  return Number(rows[0]!.stamped);
}

/** Every batch stamped above `landedSeq`, ascending: built, and not landed. A wholly written-off batch is one too. */
export async function unlandedBatches(db: Queryable, landedSeq: bigint): Promise<bigint[]> {
  const { rows } = await db.query<{ seq: bigint }>(
    "SELECT DISTINCT batch_seq AS seq FROM sync_holds WHERE state IN (1, 3) AND batch_seq > $1 ORDER BY batch_seq",
    [landedSeq.toString()],
  );
  return rows.map((row) => BigInt(row.seq));
}

const lineArg = (line: SyncLine) => ({ owner: getAddress(`0x${line.owner.toString("hex")}`), amount: line.amount });

/** `(seq, debits, credits)`: what `proposeSync` and `settleSync` take first, and what is hashed. */
export function batchArgs(batch: SyncBatch) {
  return [
    batch.seq,
    batch.debits.map(lineArg),
    batch.credits.map((credit) => ({ providerId: Number(credit.providerId), amount: credit.amount })),
  ] as const;
}

const HASHED = getAbiItem({ abi: jobRegistryAbi, name: "proposeSync" }).inputs.slice(0, 3);

/** The hash `proposeSync` stores for `batch`: `keccak256(abi.encode(seq, debits, credits))`. */
export const batchHash = (batch: SyncBatch): Hex => keccak256(encodeAbiParameters(HASHED, batchArgs(batch)));

/** What one owner owes one provider in batch `seq`: `Σ charge` of its charged holds there. Written-off owners are not read. */
export async function batchCharges(
  db: Queryable,
  seq: bigint,
): Promise<{ owner: Buffer; providerId: bigint; charge: bigint }[]> {
  const { rows } = await db.query<{ owner: Buffer; provider_id: bigint; charge: bigint }>(
    `SELECT owner, provider_id, sum(charge) AS charge FROM sync_holds
      WHERE batch_seq = $1 AND state = 1 GROUP BY owner, provider_id ORDER BY owner, provider_id`,
    [seq.toString()],
  );
  return rows.map((row) => ({ owner: row.owner, providerId: BigInt(row.provider_id), charge: BigInt(row.charge) }));
}

/** A batch's write-off: who was short, and who bore it. */
export interface WriteOff {
  seq: bigint;
  /** `no_proof`: written off at propose, no signature left; `short`: a balance short at settle. */
  cause: "no_proof" | "short";
  /** Each owner that could not be debited its whole line: what it owed, and what it is debited. */
  short: { owner: Buffer; owed: bigint; debited: bigint }[];
  /** `Σ (owed − debited)`. */
  gap: bigint;
  /** How much of the gap came out of the batch's fees. */
  feesAbsorbed: bigint;
  /** What the rest cut from each provider. */
  cuts: { providerId: bigint; cut: bigint }[];
}

/**
 * `total` split over `weights` by largest remainder, so the shares sum to
 * `total` exactly: each `floor(total × w / W)`, and the units left over one
 * each to the largest `(total × w) mod W`, ties to the lower provider id. With
 * `total ≤ W` no share exceeds its weight. Ascending by provider id.
 */
function apportion(total: bigint, weights: ReadonlyMap<bigint, bigint>): { providerId: bigint; cut: bigint }[] {
  const sum = [...weights.values()].reduce((acc, value) => acc + value, 0n);
  const shares = [...weights.entries()]
    .filter(([, weight]) => weight > 0n)
    .map(([providerId, weight]) => ({ providerId, cut: (total * weight) / sum, remainder: (total * weight) % sum }))
    .sort((a, b) => (a.providerId < b.providerId ? -1 : 1));
  let left = total - shares.reduce((acc, share) => acc + share.cut, 0n);
  const byRemainder = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? (a.providerId < b.providerId ? -1 : 1) : a.remainder > b.remainder ? -1 : 1,
  );
  for (const share of byRemainder) {
    if (left === 0n) break;
    share.cut += 1n;
    left -= 1n;
  }
  return shares.map(({ providerId, cut }) => ({ providerId, cut }));
}

/**
 * The batch with each short owner's line capped at `debitable`, what
 * `settleSync` will take from it, the treasury bearing the gap first:
 *
 *   * the gap `G = Σ (line − debitable)` over the short owners comes out of the
 *     batch's fees `F = Σ lines − Σ credits` first, and every credit stands;
 *   * only `R = G − F`, when positive, is cut from credits, from the providers
 *     that served the short owners, in proportion to `owed_p`, what each was
 *     owed from them (`W = Σ owed_p`). `R ≤ W` whenever the batch's fees are
 *     whole: a short owner's line is its charges plus their fees, and `F`
 *     includes those fees.
 *   * after a write-off ({@link readNetted}) has spent the fees, `R` may pass
 *     `W`: those providers are then cut `owed_p` each, and `R − W` comes out of
 *     every credit in proportion to what is left of it. `R ≤ Σ credits`, as
 *     `G ≤ Σ lines`.
 *
 * Rounding is largest remainder ({@link apportion}), so the cuts sum to `R`
 * exactly, and no credit goes below zero. The result has
 * `Σ credits = Σ lines` when `R > 0`, `Σ credits ≤ Σ lines` otherwise, every
 * line at or under what its owner can be debited, and every other line and
 * credit exactly as it was.
 *
 * `debitable` is what each owner can be debited, keyed by its lower-case hex;
 * an owner has one line per batch, so one figure each. `charges` is what each
 * owner owes each provider in the batch ({@link batchCharges}). `null` when no
 * owner is short.
 */
export function writeOffShort(
  batch: SyncBatch,
  debitable: ReadonlyMap<string, bigint>,
  charges: readonly { owner: Buffer; providerId: bigint; charge: bigint }[],
  cause: WriteOff["cause"],
): { batch: SyncBatch; writeOff: WriteOff } | null {
  const key = (owner: Buffer) => owner.toString("hex");
  const short: WriteOff["short"] = [];
  const debits = batch.debits.map((line): SyncLine => {
    const room = debitable.get(key(line.owner));
    if (room === undefined) throw new Error(`no debitable figure read for owner 0x${key(line.owner)}`);
    if (line.amount <= room) return line;
    short.push({ owner: line.owner, owed: line.amount, debited: room });
    return { owner: line.owner, amount: room };
  });
  if (short.length === 0) return null;

  const gap = short.reduce((sum, entry) => sum + entry.owed - entry.debited, 0n);
  const shortOwners = new Set(short.map((entry) => key(entry.owner)));
  let credits = batch.credits;
  let cuts: WriteOff["cuts"] = [];
  if (gap > batch.fee) {
    const rest = gap - batch.fee;
    const owed = new Map<bigint, bigint>();
    for (const row of charges) {
      if (shortOwners.has(key(row.owner))) owed.set(row.providerId, (owed.get(row.providerId) ?? 0n) + row.charge);
    }
    const total = [...owed.values()].reduce((sum, value) => sum + value, 0n);
    const cutOf = new Map(apportion(rest < total ? rest : total, owed).map((entry) => [entry.providerId, entry.cut]));
    if (rest > total) {
      const room = new Map(batch.credits.map((credit) => [credit.providerId, credit.amount - (cutOf.get(credit.providerId) ?? 0n)]));
      for (const entry of apportion(rest - total, room)) {
        cutOf.set(entry.providerId, (cutOf.get(entry.providerId) ?? 0n) + entry.cut);
      }
    }
    credits = batch.credits.map((credit) => ({
      providerId: credit.providerId,
      amount: credit.amount - (cutOf.get(credit.providerId) ?? 0n),
    }));
    cuts = batch.credits
      .map((credit) => ({ providerId: credit.providerId, cut: cutOf.get(credit.providerId) ?? 0n }))
      .filter((entry) => entry.cut > 0n);
  }
  const debited = debits.reduce((sum, line) => sum + line.amount, 0n);
  const credited = credits.reduce((sum, credit) => sum + credit.amount, 0n);
  return {
    batch: { seq: batch.seq, debits, credits, fee: debited - credited },
    writeOff: {
      seq: batch.seq,
      cause,
      short,
      gap,
      feesAbsorbed: gap > batch.fee ? batch.fee : gap,
      cuts,
    },
  };
}
