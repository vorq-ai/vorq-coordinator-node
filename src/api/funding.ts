import { jobRegistryAbi } from "../abi/jobRegistry.js";
import { atFloor, type Chain } from "../chain/client.js";
import type { Address } from "../config.js";
import type { Queryable } from "../db/db.js";
import { HELD } from "../match/held.js";
import { lockOf } from "../orders.js";
import { syncReserved } from "../sync.js";
import { viewRead } from "./chain-failure.js";
import { ApiError } from "./errors.js";
import { subjectQueue } from "./queue.js";

/**
 * Can an owner fund what it orders?
 *
 * A client pays from a prepaid balance inside `JobRegistry`, and an order locks
 * its `cap + feeCap + gasFee` out of that balance only when a provider claims
 * it. Between the two the order rests in this node's database, so the chain's
 * balance does not yet show what it owes. These reads put the two together: the
 * submission door refuses an order the balance cannot cover once the owner's
 * other open orders are counted.
 */

/**
 * One queue per owner for every funds decision and the write it justifies —
 * a post's hold, a batch line's hold, a deposit's relay, a sync call's lock.
 *
 * Each of those reads `available` and then writes against it. Two of them on
 * one owner, interleaved, both read the same `available` and both write, which
 * leaves `reserved` above `balance`: held orders no claim can fund. Run under
 * this, the second reads what the first wrote. One instance for the process,
 * because the three callers — the submission door, the deposit door and the
 * batch worker — must queue behind each other, not each behind its own kind.
 */
const fundsQueue = subjectQueue("funds operations");

/** Runs `fn` with no other funds decision for `owner` in flight in this process. */
export function underOwnerFunds<T>(owner: Address, fn: () => Promise<T>): Promise<T> {
  return fundsQueue(owner.toLowerCase(), fn);
}

/**
 * The owner's prepaid balance — `JobRegistry.balanceOf`, which is already net of
 * every claimed job's lock and every landed sync batch's debit — and
 * `JobRegistry.syncSeq`, the last sync batch landed, **read at one block**.
 * Pinned to the node's floor like every read that decides an answer
 * (`atFloor`), so a deposit this node just relayed is seen. A failed read is the
 * node's, never a verdict on the request (`viewRead`).
 *
 * One block for both, because the sync reservation counts a charge until its
 * batch lands: a balance read after the landing beside a seq read before it
 * would count that batch's charges twice.
 */
export function ledgerOf(
  chain: Chain,
  jobRegistry: Address,
  owner: Address,
): Promise<{ balance: bigint; landedSeq: bigint }> {
  return viewRead("balance_read", () =>
    atFloor(chain, async (pin) => {
      const [balance, landedSeq] = await Promise.all([
        chain.publicClient.readContract({
          address: jobRegistry,
          abi: jobRegistryAbi,
          functionName: "balanceOf",
          args: [owner],
          ...pin,
        }),
        chain.publicClient.readContract({
          address: jobRegistry,
          abi: jobRegistryAbi,
          functionName: "syncSeq",
          ...pin,
        }),
      ]);
      return { balance, landedSeq: BigInt(landedSeq) };
    }),
  );
}

/**
 * `JobRegistry.exitAt(owner)` at the node's floor: 0, or the unix second from
 * which `withdraw(owner)` pays the owner's whole balance out. While it is set
 * `claim` refuses the owner (`OwnerExiting`), so nothing new may lock its funds.
 */
export function exitAtOf(chain: Chain, jobRegistry: Address, owner: Address): Promise<bigint> {
  return viewRead("exit_read", () =>
    atFloor(chain, (pin) =>
      chain.publicClient.readContract({
        address: jobRegistry,
        abi: jobRegistryAbi,
        functionName: "exitAt",
        args: [owner],
        ...pin,
      }),
    ),
  );
}

/** `409 owner_exiting`: the owner requested its withdrawal, so no claim can lock its funds. */
export const ownerExiting = (owner: Address, exitAt: bigint): ApiError =>
  new ApiError(
    409,
    "invalid_request",
    `${owner} requested its withdrawal (paid out at ${new Date(Number(exitAt) * 1000).toISOString()}): ` +
      "no new order can lock its balance. Deposit again after the withdrawal to place orders.",
    "owner",
    "owner_exiting",
  );

/** Refuses an owner whose exit is pending; see {@link exitAtOf}. */
export async function refuseExiting(chain: Chain, jobRegistry: Address, owner: Address): Promise<void> {
  const exitAt = await exitAtOf(chain, jobRegistry, owner);
  if (exitAt !== 0n) throw ownerExiting(owner, exitAt);
}

/**
 * What this owner's open, unexpired orders will lock when they are claimed:
 * `cap + feeCap + gasFee` each, `JobRegistry._locked` restated, at the gas fee
 * each was quoted.
 *
 * Each order locks separately, so a balance that covers one order and not ten
 * would otherwise accept all ten and fund only the first claim.
 */
export async function openObligations(
  db: Queryable,
  owner: Buffer,
  feeBps: number,
  now: bigint,
): Promise<bigint> {
  const { rows } = await db.query<{
    rate_in: string;
    rate_out: string;
    units_in: string;
    units_out: string;
    gas_fee: string;
  }>(
    `SELECT rate_in, rate_out, units_in, units_out, gas_fee FROM jobs
      WHERE owner = $1 AND state = 0 AND ${HELD} AND expires_at >= $2`,
    [owner, now.toString()],
  );
  let total = 0n;
  for (const row of rows) {
    total += lockOf(
      {
        rateIn: BigInt(row.rate_in),
        rateOut: BigInt(row.rate_out),
        unitsIn: BigInt(row.units_in),
        unitsOut: BigInt(row.units_out),
      },
      feeBps,
      BigInt(row.gas_fee),
    );
  }
  return total;
}

/** The owner's balance, what its open orders and sync calls reserve, and what is left for anything new. */
export interface Funds {
  balance: bigint;
  reserved: bigint;
  /** `balance − reserved`, floored at 0. */
  available: bigint;
}

/**
 * {@link ledgerOf}, {@link openObligations} and the sync calls' reservation
 * (`syncReserved`: open locks, and charges whose batch has not landed)
 * together. Every funds decision reads this, under {@link underOwnerFunds}: the
 * job quote, the batch planner, the balance read and the sync hold door.
 */
export async function fundsOf(
  chain: Chain,
  db: Queryable,
  jobRegistry: Address,
  owner: Address,
  feeBps: number,
  now: bigint,
): Promise<Funds> {
  const ownerBytes = Buffer.from(owner.slice(2), "hex");
  const [{ balance, landedSeq }, orders] = await Promise.all([
    ledgerOf(chain, jobRegistry, owner),
    openObligations(db, ownerBytes, feeBps, now),
  ]);
  const sync = await syncReserved(db, ownerBytes, now, landedSeq);
  const reserved = orders + sync;
  const available = balance > reserved ? balance - reserved : 0n;
  return { balance, reserved, available };
}

/** What `owner` can still fund: its balance less what its open orders will lock. Negative when over-committed. */
export async function fundsLeft(
  chain: Chain,
  db: Queryable,
  jobRegistry: Address,
  owner: Address,
  feeBps: number,
  now: bigint,
): Promise<bigint> {
  const { balance, reserved } = await fundsOf(chain, db, jobRegistry, owner, feeBps, now);
  return balance - reserved;
}
