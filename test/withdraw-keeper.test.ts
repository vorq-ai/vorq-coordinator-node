import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { jobRegistryAbi } from "../src/abi/jobRegistry.js";
import type { Db } from "../src/db/db.js";
import {
  startWithdrawKeeper,
  WITHDRAW_BACKOFF_MAX_MS,
  WITHDRAW_BATCH,
  WITHDRAW_INTERVAL_MS,
  WithdrawBackoff,
  withdrawTick,
} from "../src/keepers/withdrawals.js";
import { refusedBroadcast, stubChain, testConfig, type Simulate } from "./support/stub-chain.js";

/**
 * The withdraw keeper: `withdraw(owner)` for every owner whose requested exit
 * is due by the chain's clock. Driven against a canned endpoint (block
 * timestamp 1 800 000 000) and a stub store holding only `owner_exits`.
 */

const config = testConfig();
const CHAIN_NOW = 1_800_000_000n;
const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"b2".repeat(20)}`);
const C = getAddress(`0x${"c3".repeat(20)}`);

/**
 * The stub store: the pending exits, oldest first, and nothing else — less the
 * owners the pass leaves out (`$2`), at most `$1` of them.
 */
function exitsDb(exits: [Hex, bigint][], seen: unknown[][] = []): Db {
  const query = (async (text: string, params?: readonly unknown[]) => {
    if (text.includes("FROM owner_exits")) {
      seen.push([...(params ?? [])]);
      const [limit, waiting] = params as [number, Buffer[]];
      const rows = exits
        .map(([owner, exitAt]) => ({ owner: Buffer.from(owner.slice(2), "hex"), exit_at: exitAt }))
        .filter((row) => !waiting.some((w) => w.equals(row.owner)));
      return { rows: rows.slice(0, limit) };
    }
    throw new Error(`stubDb: unexpected query ${text}`);
  }) as unknown as Db["query"];
  return {
    query,
    tx: (fn) => fn({ query }),
    migrate: () => Promise.reject(new Error("no migration expected")),
    close: async () => undefined,
  };
}

const withdrawnLog = (owner: Hex, amount: bigint) => ({
  address: config.addresses.jobRegistry,
  topics: encodeEventTopics({ abi: jobRegistryAbi, eventName: "Withdrawn", args: { owner } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint128" }], [amount]),
  blockNumber: "0x3e8",
  blockHash: `0x${"ab".repeat(32)}`,
  transactionHash: `0x${"cd".repeat(32)}`,
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed: false,
});

function build(options: { simulate?: () => Simulate; sendError?: () => unknown } = {}) {
  const pending: unknown[][] = [];
  const stub = stubChain(config, {
    simulate: options.simulate,
    sendError: options.sendError,
    receiptLogs: () => pending.shift() ?? [],
  });
  return { stub, pending };
}

const calls = (relayed: Hex[]) =>
  relayed.map((data) => {
    const call = decodeFunctionData({ abi: jobRegistryAbi, data });
    return [call.functionName, call.args ?? []];
  });

describe("the withdraw keeper", () => {
  it("relays withdraw(owner) for every exit due by the chain's clock, and leaves the rest", async () => {
    const { stub, pending } = build();
    pending.push([withdrawnLog(A, 500n)], [withdrawnLog(B, 0n)]);
    const seen: unknown[][] = [];
    const errors: unknown[] = [];

    const run = await withdrawTick(
      { db: exitsDb([[A, CHAIN_NOW - 60n], [B, CHAIN_NOW], [C, CHAIN_NOW + 1n]], seen), chain: stub.chain, config },
      new WithdrawBackoff(),
      (error) => errors.push(error),
    );

    expect(errors).toEqual([]);
    expect(run).toEqual({ candidates: 2, withdrawn: 2, skipped: 0 });
    expect(calls(stub.relayed)).toEqual([
      ["withdraw", [A]],
      ["withdraw", [B]],
    ]);
    // Each was simulated from the relayer first.
    expect(stub.simulated).toHaveLength(2);
    for (const from of stub.simulatedFrom) {
      expect(from?.toLowerCase()).toBe(stub.chain.account.address.toLowerCase());
    }
    // One bounded read of the index per pass, nobody backed off.
    expect(seen).toEqual([[WITHDRAW_BATCH, []]]);
  });

  it("makes no chain call at all when no exit is pending", async () => {
    const { stub } = build();
    const run = await withdrawTick({ db: exitsDb([]), chain: stub.chain, config }, new WithdrawBackoff(), () => undefined);
    expect(run).toEqual({ candidates: 0, withdrawn: 0, skipped: 0 });
    expect(stub.requests).toEqual([]);
  });

  it("skips an exit the simulate refuses ExitNotDue — paid out by somebody else since the read", async () => {
    const { stub } = build({ simulate: () => ({ kind: "revert", errorName: "ExitNotDue" }) });
    const run = await withdrawTick(
      { db: exitsDb([[A, CHAIN_NOW]]), chain: stub.chain, config },
      new WithdrawBackoff(),
      () => undefined,
    );
    expect(run).toEqual({ candidates: 1, withdrawn: 0, skipped: 1 });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("reports any other refusal and relays nothing for it", async () => {
    const { stub } = build({ simulate: () => ({ kind: "opaque", data: "0xdeadbeef" }) });
    const failed: string[] = [];
    const run = await withdrawTick(
      { db: exitsDb([[A, CHAIN_NOW]]), chain: stub.chain, config },
      new WithdrawBackoff(),
      (_e, owner) => failed.push(owner),
    );
    expect(failed).toEqual([A.toLowerCase()]);
    expect(run).toEqual({ candidates: 1, withdrawn: 0, skipped: 0 });
    expect(stub.broadcasts).toHaveLength(0);
  });

  it("reports one owner's failed send and carries on to the next", async () => {
    let sends = 0;
    const { stub, pending } = build({ sendError: () => ((sends += 1) === 1 ? refusedBroadcast() : undefined) });
    pending.push([withdrawnLog(B, 7n)]);
    const failed: string[] = [];

    const run = await withdrawTick(
      { db: exitsDb([[A, CHAIN_NOW], [B, CHAIN_NOW]]), chain: stub.chain, config },
      new WithdrawBackoff(),
      (_e, owner) => failed.push(owner),
    );

    expect(failed).toEqual([A.toLowerCase()]);
    expect(run).toEqual({ candidates: 2, withdrawn: 1, skipped: 0 });
  });

  it("backs off a failing owner, doubling up to an hour, and reports it once per step", async () => {
    let now = 0;
    const backoff = new WithdrawBackoff(() => now);
    const { stub } = build({ simulate: () => ({ kind: "opaque", data: "0xdeadbeef" }) });
    const deps = { db: exitsDb([[A, CHAIN_NOW]]), chain: stub.chain, config };
    const delays: (number | undefined)[] = [];
    const report = (_e: unknown, _o: string, retryInMs?: number) => delays.push(retryInMs);

    await withdrawTick(deps, backoff, report);
    expect(delays).toEqual([WITHDRAW_INTERVAL_MS]);
    // Not due yet: left out of the read, no chain call, no second report.
    now += WITHDRAW_INTERVAL_MS - 1;
    expect(await withdrawTick(deps, backoff, report)).toEqual({ candidates: 0, withdrawn: 0, skipped: 0 });
    expect(delays).toHaveLength(1);
    now += 1;
    await withdrawTick(deps, backoff, report);
    expect(delays).toEqual([WITHDRAW_INTERVAL_MS, 2 * WITHDRAW_INTERVAL_MS]);
    for (let i = 0; i < 10; i += 1) {
      now += WITHDRAW_BACKOFF_MAX_MS;
      await withdrawTick(deps, backoff, report);
    }
    expect(delays.at(-1)).toBe(WITHDRAW_BACKOFF_MAX_MS);
    expect(stub.simulated).toHaveLength(12);
  });

  it("does not let a full batch of failing owners starve the exits behind them", async () => {
    const failing = Array.from({ length: WITHDRAW_BATCH }, (_, i) =>
      getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`),
    );
    let refuse = true;
    const { stub, pending } = build({
      simulate: () => (refuse ? { kind: "opaque", data: "0xdeadbeef" } : { kind: "ok" }),
    });
    const exits = [...failing.map((owner, i): [Hex, bigint] => [owner, CHAIN_NOW - 100n + BigInt(i)])];
    exits.push([C, CHAIN_NOW]);
    const backoff = new WithdrawBackoff(() => 0);
    const deps = { db: exitsDb(exits), chain: stub.chain, config };

    // The oldest 25 fill the first pass and all fail; C is past the batch.
    expect(await withdrawTick(deps, backoff, () => undefined)).toEqual({
      candidates: WITHDRAW_BATCH,
      withdrawn: 0,
      skipped: 0,
    });

    // The next pass reads past the backed-off owners to C, and pays it.
    refuse = false;
    pending.push([withdrawnLog(C, 9n)]);
    expect(await withdrawTick(deps, backoff, () => undefined)).toEqual({ candidates: 1, withdrawn: 1, skipped: 0 });
    expect(calls(stub.relayed)).toEqual([["withdraw", [C]]]);
  });

  it("does not count a mined transaction with no Withdrawn as a payout (R29)", async () => {
    const { stub } = build();
    const run = await withdrawTick(
      { db: exitsDb([[A, CHAIN_NOW]]), chain: stub.chain, config },
      new WithdrawBackoff(),
      () => undefined,
    );
    expect(stub.broadcasts).toHaveLength(1);
    expect(run?.withdrawn).toBe(0);
  });

  it("does nothing on a node with no chain", async () => {
    const run = await withdrawTick({ db: exitsDb([[A, 0n]]), chain: null, config }, new WithdrawBackoff(), () => undefined);
    expect(run).toBeNull();
  });

  it("runs one pass at a time on its timer", async () => {
    const { stub, pending } = build();
    pending.push([withdrawnLog(A, 1n)]);
    const keeper = startWithdrawKeeper({ db: exitsDb([[A, CHAIN_NOW]]), chain: stub.chain, config }, () => undefined);
    try {
      const [first, second] = await Promise.all([keeper.tick(), keeper.tick()]);
      expect(first?.withdrawn).toBe(1);
      expect(second).toBeNull();
    } finally {
      keeper.stop();
    }
  });
});
