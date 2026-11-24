import { encodeFunctionData, parseEventLogs, type Abi, type Hex } from "viem";
import { jobRegistryAbi } from "../abi/jobRegistry.js";
import type { Chain } from "../chain/client.js";
import { decodeRevert, isVerdict } from "../chain/revert.js";
import type { Config } from "../config.js";
import type { Db } from "../db/db.js";

/**
 * The withdraw keeper: pays out every owner whose requested withdrawal is due.
 *
 * ## What it is for
 *
 * A withdrawal is a full-balance exit the owner starts itself:
 * `requestWithdraw()` from its own wallet sets `exitAt[owner]` 24 h out, and
 * from then on `claim` refuses the owner. Once `exitAt` has passed,
 * `withdraw(owner)` — permissionless and unsigned — pays the owner its whole
 * balance and clears the exit. This keeper is the somebody who sends it, so an
 * owner is paid at `exitAt` without a second transaction of its own.
 *
 * ## What it deliberately does not do
 *
 * It has **no privilege**: the relayer wallet pays the gas, the registry pays
 * the owner and nobody else, and any funded account could send the same call.
 *
 * ## How it decides whom to pay
 *
 * The pending exits are the index's `owner_exits`, oldest first. The chain's
 * clock decides which are due, as in the reclaim keeper: `withdraw` compares
 * against `block.timestamp`. Each is simulated first, so an exit somebody else
 * paid between the read and the relay — `ExitNotDue`, the contract's answer once
 * `exitAt` is cleared — is a skipped row rather than a reverted transaction, and
 * the receipt is parsed for `Withdrawn` before this reports a payout (R29). The
 * index removes the row when it applies that `Withdrawn`, so a payout is relayed
 * once.
 *
 * An owner whose payout fails — `withdraw` reverting in the token transfer, say —
 * is backed off in memory, doubling from one interval to an hour, and left out
 * of the read until it is due again, so it neither costs a relay every minute
 * nor holds a slot of the batch from the exits behind it.
 */

/**
 * How often the pass runs. Not configurable, for the reclaim keeper's reason:
 * the deadline is `exitAt`, a day out, so a minute of lateness is immaterial.
 * A pass with no exit pending reads the database and nothing else.
 */
export const WITHDRAW_INTERVAL_MS = 60_000;

/**
 * The most payouts attempted in one pass. Bounded, as reclaims are, because the
 * relayer's nonce is one counter: the backlog is spread across passes, oldest
 * first, rather than stalling every client-facing relay behind it.
 */
export const WITHDRAW_BATCH = 25;

/** How long the keeper waits for one payout's receipt. */
const RECEIPT_TIMEOUT_MS = 120_000;

/** The longest an owner whose payouts keep failing waits between attempts. */
export const WITHDRAW_BACKOFF_MAX_MS = 3_600_000;

/**
 * Owners whose last payout failed: when each may be tried again, and how many
 * failures in a row brought it there. In memory — a restart retries them all
 * once, which is harmless.
 */
export class WithdrawBackoff {
  private readonly owners = new Map<string, { next: number; failures: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The owners not to try yet, as the `bytea` the index stores. */
  waiting(): Buffer[] {
    const now = this.now();
    const out: Buffer[] = [];
    for (const [owner, state] of this.owners) if (state.next > now) out.push(Buffer.from(owner.slice(2), "hex"));
    return out;
  }

  /** One more failure; the delay until the next attempt. */
  failed(owner: string): number {
    const failures = (this.owners.get(owner)?.failures ?? 0) + 1;
    const delay = Math.min(WITHDRAW_INTERVAL_MS * 2 ** (failures - 1), WITHDRAW_BACKOFF_MAX_MS);
    this.owners.set(owner, { next: this.now() + delay, failures });
    return delay;
  }

  cleared(owner: string): void {
    this.owners.delete(owner);
  }
}

export interface WithdrawDeps {
  db: Db;
  chain: Chain | null;
  config: Config;
}

export interface WithdrawTick {
  /** Exits due by the chain's clock when the pass read them. */
  candidates: number;
  /** Payouts that landed and emitted `Withdrawn`. */
  withdrawn: number;
  /** Candidates the simulate refused `ExitNotDue`: paid out by somebody else since the read. */
  skipped: number;
}

/**
 * Reports one owner's failed payout, once per backoff step: `retryInMs` is how
 * long until it is tried again. Pass-level failures carry owner `""` and no delay.
 */
export type WithdrawError = (error: unknown, owner: string, retryInMs?: number) => void;

/**
 * One pass. Per-owner failures are reported, backed off and swallowed: one
 * payout that failed must not hold up the next owner's.
 */
export async function withdrawTick(
  deps: WithdrawDeps,
  backoff: WithdrawBackoff,
  onError: WithdrawError,
): Promise<WithdrawTick | null> {
  const chain = deps.chain;
  if (chain === null) return null;

  const { rows: pending } = await deps.db.query<{ owner: Buffer; exit_at: bigint }>(
    "SELECT owner, exit_at FROM owner_exits WHERE owner <> ALL($2::bytea[]) ORDER BY exit_at, owner LIMIT $1",
    [WITHDRAW_BATCH, backoff.waiting()],
  );
  if (pending.length === 0) return { candidates: 0, withdrawn: 0, skipped: 0 };

  // The chain's clock, because the contract's comparison is against
  // `block.timestamp` and nothing else.
  const head = await chain.publicClient.getBlock({ blockTag: "latest" });
  const due = pending.filter((row) => BigInt(row.exit_at) <= head.timestamp);

  let withdrawn = 0;
  let skipped = 0;
  for (const row of due) {
    const owner = `0x${row.owner.toString("hex")}` as Hex;
    try {
      if (await withdrawOne(chain, deps.config.addresses.jobRegistry, owner)) withdrawn += 1;
      else skipped += 1;
      backoff.cleared(owner);
    } catch (error) {
      onError(error, owner, backoff.failed(owner));
    }
  }
  return { candidates: due.length, withdrawn, skipped };
}

/**
 * One owner. `true` when the payout landed, `false` when the simulate refused it
 * `ExitNotDue`. Any other failure throws, for the pass to report.
 */
async function withdrawOne(chain: Chain, registry: Hex, owner: Hex): Promise<boolean> {
  const data = encodeFunctionData({ abi: jobRegistryAbi, functionName: "withdraw", args: [owner] });
  try {
    await chain.publicClient.call({ account: chain.account.address, to: registry, data });
  } catch (error) {
    if (isVerdict(error) && decodeRevert(error, [jobRegistryAbi as Abi]).reason === "ExitNotDue") return false;
    throw error;
  }
  const hash = await chain.relay({ to: registry, data });
  const receipt = await chain.receipt(hash, RECEIPT_TIMEOUT_MS);
  // R29: a mined transaction is not proof of the effect. The event is.
  return (
    parseEventLogs({
      abi: jobRegistryAbi,
      eventName: "Withdrawn",
      logs: receipt.logs,
    }).length > 0
  );
}

/**
 * The keeper on a timer, shaped like the reclaim and payout keepers: an exported
 * `tick` so tests drive passes deterministically, a re-entrancy guard because a
 * pass can outlast the interval, and `unref` so housekeeping never holds a
 * SIGTERM open.
 */
export function startWithdrawKeeper(
  deps: WithdrawDeps,
  onError: WithdrawError,
  intervalMs: number = WITHDRAW_INTERVAL_MS,
): { stop: () => void; tick: () => Promise<WithdrawTick | null> } {
  const backoff = new WithdrawBackoff();
  let running = false;
  const tick = async (): Promise<WithdrawTick | null> => {
    if (running) return null;
    running = true;
    try {
      return await withdrawTick(deps, backoff, onError);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick().catch((error: unknown) => onError(error, "")), intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}
