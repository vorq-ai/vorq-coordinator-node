import {
  createWalletClient,
  custom,
  encodeFunctionData,
  getAddress,
  parseEventLogs,
  zeroHash,
  type Abi,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { jobRegistryAbi } from "../abi/jobRegistry.js";
import { atFloor, type Chain } from "../chain/client.js";
import { decodeRevert, isVerdict } from "../chain/revert.js";
import type { Config } from "../config.js";
import type { Db } from "../db/db.js";
import {
  batchArgs,
  batchCharges,
  batchHash,
  proofsFor,
  readBatch,
  readNetted,
  stampBatch,
  unlandedBatches,
  writeOffOwners,
  writeOffShort,
  type SyncBatch,
  type SyncProof,
  type WriteOff,
} from "../sync.js";

/**
 * The sync settlement keeper: puts the sync tier's charges on chain from the
 * settler key, each batch proposed first and settled `syncDelay` later.
 *
 * ## What a batch is
 *
 * Sync calls are charged in this node's database (`api/routes/sync.ts`). Each
 * pass nets every charged, unbatched hold per owner and per provider — one line
 * of `Σ (charge + fee)` per owner, one credit of `Σ charge` per provider, so
 * `Σ lines = Σ credits + fees` — stamps it as the next `seq` and sends
 * `proposeSync(seq, debits, credits, proofs)`. Each owner carries its latest
 * stored `SyncCall` signature as its proof, with the wallet's `SyncKey`
 * signature when a session key signed it. Nothing moves then. Once the proposal is `syncDelay` old and every
 * batch before it has landed, the pass sends `settleSync` with the same lines.
 * The contract takes each `seq` once and in order, so a batch can never land twice.
 *
 * ## The chain decides every step
 *
 * A pass reads `syncSeq` and, for each stamped batch above it in order, the
 * chain's `syncProposed(seq)`. A batch the chain does not hold as this node
 * built it, or holds from an earlier `settlerEpoch`, is proposed (again), with
 * proofs read afresh: every `setSettler` starts a new epoch and voids every
 * pending proposal, even when it sets an address that held the role before, and
 * the new key waits the delay afresh. A different batch in the current epoch is
 * the settler key in someone else's hands, reported through `onForeign` and
 * proposed over. A batch that is next and due is settled. No table records any
 * of it: a restart, a dropped transaction or a reverted one is the same pass.
 *
 * A transaction the last pass left in flight is waited on first; once it is
 * mined or gone, the reads above say what happened.
 *
 * ## An expired signature
 *
 * An owner whose every stored signature expires within
 * {@link SYNC_PROOF_MARGIN_SECS} of the chain's clock — only after a keeper
 * outage — cannot be debited. Its rows of that batch are written off before the
 * proposal (`writeOffOwners`, state 3): the batch has no line for it, and its
 * charges are borne treasury first, as a short wallet's are (`readNetted`),
 * reported through `onWriteOff`. The move is stored, so the batch's hash stays
 * what every later read builds. A proof is the latest signature inside the
 * chain's `ExpiryTooFar` bound, so `ExpiryTooFar` from the simulation means
 * every signature is ahead of the chain's clock, and only waits for the retry.
 *
 * ## A short wallet: the treasury bears it
 *
 * `settleSync` debits each owner what its balance holds. The fee absorbs the
 * shortfall first; past the fee the batch reverts `CreditsExceedDebits`, and
 * only then does the pass read the owners' balances at one block and cut the
 * providers that served the short wallets (`writeOffShort` in `../sync.ts`) through `settleSync`'s `cuts`. Every
 * shortfall that lands is reported at error level, from the batch's own
 * `SyncDebited` logs, also when the settle is mined after its receipt wait
 * timed out. The settle is kept in memory only: one still in flight at a
 * restart is not reported, and its `SyncDebited` logs are the record.
 *
 * A pass stamps one new batch, of at most {@link SYNC_BATCH_OWNERS} owners,
 * and stamps another only while the last one was full: charges that arrive
 * while it waits on receipts go in the next pass's batch.
 *
 * ## Who is paid what
 *
 * The keeper decides nothing about money: every amount is a charge the doors
 * priced. It sends from `SETTLER_KEY`, the registry's curation-set `settler`,
 * and from nothing else; the relayer account never sends a batch.
 */

/**
 * The most owners one batch carries. Measured per line (execution, then with
 * calldata): a direct proof costs 7.1k gas (~10.5k) and ~450 calldata bytes at
 * `proposeSync`, a session proof 11.8k (~16.3k) and ~550 bytes; a debit 8.7k
 * at `settleSync`, a credit 9.3k. At 200 sessions the propose stays near 3.3M
 * gas and 110 KB, inside the 128 KB a node's pool takes, and the settle near
 * 2M gas.
 */
export const SYNC_BATCH_OWNERS = 200;

/** How long a proof must outlive the chain's clock to be proposed: the propose, and its landing. */
export const SYNC_PROOF_MARGIN_SECS = 600n;

/** `proposeSync` refuses a proof expiring past its clock + `SYNC_CONSENT` + this (`ExpiryTooFar`). */
export const SYNC_EXPIRY_SLACK_SECS = 600n;

/** How long the keeper waits for one transaction's receipt. */
export const SYNC_RECEIPT_TIMEOUT_MS = 120_000;

/**
 * The retry after a pass that failed or left a batch in flight: 60 s, doubling
 * to an hour, until a pass ends clean. The interval alone would leave a batch
 * for a whole `SYNC_SETTLE_INTERVAL_SECS`.
 */
export const SYNC_RETRY_MS = 60_000;
export const SYNC_RETRY_MAX_MS = 3_600_000;

/**
 * How long past a batch's due time the keeper wakes for it: the chain's clock is
 * its last block's, a moment behind this one, and a pass the chain refuses as
 * early costs a whole {@link SYNC_RETRY_MS}.
 */
export const SYNC_DUE_SLACK_MS = 3_000;

/** The margin `assertSyncTiming` keeps under the exit delay and the consent: index lag and the batch's own landing. */
export const SYNC_TIMING_MARGIN_SECS = 3600n;

export interface SyncSettleDeps {
  db: Db;
  chain: Chain | null;
  config: Config;
  /** `JobRegistry.syncDelay`, read at boot by {@link assertSyncTiming}. */
  syncDelay: bigint;
  /** `JobRegistry.SYNC_CONSENT`, read at boot by {@link assertSyncTiming}: bounds a proof's expiry from above. */
  syncConsent: bigint;
}

export interface SyncSettleTick {
  /** `syncSeq` when the pass began. */
  landed: bigint;
  /** Every batch this pass proposed, again or for the first time. */
  proposed: bigint[];
  /** Every batch this pass settled. */
  settled: bigint[];
  /** The batch the pass left in flight, or due and refused as early by the chain's clock. */
  waiting: bigint | null;
}

/** A proposal in the current settler epoch that is not the batch this node built. */
export interface ForeignProposal {
  seq: bigint;
  /** What the chain holds. */
  hash: Hex;
  /** What this node built for `seq`. */
  expected: Hex;
}

/** The settler's signer, over the chain handle's own transport. */
export interface Settler {
  account: PrivateKeyAccount;
  wallet: WalletClient;
}

export function settlerOf(chain: Chain, settlerKey: string): Settler {
  const account = privateKeyToAccount(settlerKey as Hex);
  const wallet = createWalletClient({
    account,
    chain: chain.chain,
    transport: custom({ request: (args) => chain.publicClient.request(args as never) }, { retryCount: 0 }),
  });
  return { account, wallet };
}

/**
 * The keeper's memory across passes: the last transaction it sent, and its
 * batch. A settle keeps its lines and cuts, so one mined after its wait timed
 * out still reports its shortfall.
 */
export interface SyncSettleState {
  sent: { seq: bigint; hash: Hex; settle?: { batch: SyncBatch; cuts: readonly bigint[] } } | null;
}

export interface SyncSettleOptions {
  maxOwners?: number;
  receiptTimeoutMs?: number;
  onWriteOff?: (writeOff: WriteOff) => void;
  onForeign?: (proposal: ForeignProposal) => void;
  /**
   * The next batch to land is proposed and not yet due: `at` is when it is, in
   * Unix seconds. Called once per pass that leaves it so.
   */
  onDue?: (at: bigint) => void;
}

const hex = (bytes: Buffer): Hex => `0x${bytes.toString("hex")}`;

/** `proofs[i]` is `batch.debits[i]`'s; every debit owner must have one. */
const proposeData = (batch: SyncBatch, proofs: ReadonlyMap<string, SyncProof>): Hex =>
  encodeFunctionData({
    abi: jobRegistryAbi,
    functionName: "proposeSync",
    args: [
      ...batchArgs(batch),
      batch.debits.map((debit) => {
        const proof = proofs.get(debit.owner.toString("hex"));
        if (proof === undefined) throw new Error(`no proof for debit owner 0x${debit.owner.toString("hex")}`);
        return {
          provider: Number(proof.provider),
          cap: proof.cap,
          expiry: proof.expiry,
          nonce: hex(proof.nonce),
          sig: hex(proof.sig),
          keySig: proof.keySig === null ? "0x" : hex(proof.keySig),
        };
      }),
    ],
  });

const settleData = (batch: SyncBatch, cuts: readonly bigint[]): Hex =>
  encodeFunctionData({ abi: jobRegistryAbi, functionName: "settleSync", args: [...batchArgs(batch), cuts] });

/**
 * Refuses to start when a charge could still be unsettled at its payer's exit,
 * or proposed after its signature expired: the longest hold, a pass to propose
 * it, `syncDelay`, a pass to settle it and {@link SYNC_TIMING_MARGIN_SECS} must
 * fit in both `WITHDRAW_DELAY` and `SYNC_CONSENT / 2`, the least a session
 * call has left when it is taken. All three are read from the registry.
 * Returns `syncDelay` and `SYNC_CONSENT`.
 */
export async function assertSyncTiming(
  chain: Chain,
  config: Config,
): Promise<{ syncDelay: bigint; syncConsent: bigint }> {
  const read = (functionName: "syncDelay" | "WITHDRAW_DELAY" | "SYNC_CONSENT") =>
    // R77-off-request-path: a boot read, whose failure stops the process before it serves.
    chain.publicClient.readContract({ address: config.addresses.jobRegistry, abi: jobRegistryAbi, functionName });
  const [syncDelay, exitDelay, consent] = (await Promise.all([read("syncDelay"), read("WITHDRAW_DELAY"), read("SYNC_CONSENT")])).map(
    (value) => BigInt(value),
  ) as [bigint, bigint, bigint];
  const half = consent / 2n;
  const bound = exitDelay < half ? exitDelay : half;
  const worst =
    BigInt(config.sync.holdSecs) + 2n * BigInt(config.sync.settleIntervalSecs) + syncDelay + SYNC_TIMING_MARGIN_SECS;
  if (worst > bound) {
    throw new Error(
      `SYNC_HOLD_SECS (${config.sync.holdSecs}) + 2 × SYNC_SETTLE_INTERVAL_SECS (${config.sync.settleIntervalSecs}) + ` +
        `the registry's syncDelay (${syncDelay}) + ${SYNC_TIMING_MARGIN_SECS} s is ${worst} s, past the lesser of its ` +
        `${exitDelay} s exit delay and ${half} s, half its ${consent} s sync consent: a sync charge could still be unsettled when ` +
        "its payer's withdrawal pays out, or be proposed after its signature expired. " +
        "Lower SYNC_SETTLE_INTERVAL_SECS or SYNC_HOLD_SECS",
    );
  }
  return { syncDelay, syncConsent: consent };
}

/**
 * One pass: propose every stamped batch the chain does not hold as built,
 * settle each one that is next and due, then stamp and propose the charges
 * since. A failure throws, for the timer to report; the stamped rows stay
 * stamped and the next pass takes them up from the chain's state.
 */
export async function syncSettleTick(
  deps: SyncSettleDeps,
  settler: Settler,
  state: SyncSettleState,
  options: SyncSettleOptions = {},
): Promise<SyncSettleTick | null> {
  const chain = deps.chain;
  if (chain === null) return null;
  const registry = deps.config.addresses.jobRegistry;
  const maxOwners = options.maxOwners ?? SYNC_BATCH_OWNERS;
  const proposed: bigint[] = [];
  const settled: bigint[] = [];

  // At the node's floor: after a block this node has seen, so a lagging
  // load-balanced endpoint cannot answer the value from before it.
  const readLanded = async () =>
    BigInt(
      await atFloor(chain, (pin) =>
        // R77-off-request-path: a keeper read with no caller, whose failure is reported to the log.
        chain.publicClient.readContract({ address: registry, abi: jobRegistryAbi, functionName: "syncSeq", ...pin }),
      ),
    );
  const readEpoch = () =>
    atFloor(chain, (pin) =>
      // R77-off-request-path: a keeper read with no caller, whose failure is reported to the log.
      chain.publicClient.readContract({ address: registry, abi: jobRegistryAbi, functionName: "settlerEpoch", ...pin }),
    );
  const readProposal = async (seq: bigint) => {
    const [hash, epoch, at] = await atFloor(chain, (pin) =>
      // R77-off-request-path: a keeper read with no caller, whose failure is reported to the log.
      chain.publicClient.readContract({
        address: registry,
        abi: jobRegistryAbi,
        functionName: "syncProposed",
        args: [seq],
        ...pin,
      }),
    );
    return { hash, epoch, at };
  };
  const first = await readLanded();
  let landed = first;
  const result = (waiting: bigint | null): SyncSettleTick => ({ landed: first, proposed, settled, waiting });
  // The pass reads the batches again after it stamps one: the time is named once.
  let named: bigint | null = null;
  const nameDue = (at: bigint) => {
    if (at === named) return;
    named = at;
    options.onDue?.(at);
  };

  if (state.sent !== null) {
    const mined = await minedIn(chain, state.sent.hash);
    if (mined === null) return result(state.sent.seq);
    // Mined, or dropped: either way the reads below say where its batch stands.
    if (mined !== undefined) {
      chain.saw(mined);
      const settle = state.sent.settle;
      if (settle !== undefined) {
        const receipt = await chain.publicClient.getTransactionReceipt({ hash: state.sent.hash });
        // A reverted settle debited nothing: the pass below takes the batch up again.
        if (receipt.status === "success" && parseEventLogs({ abi: jobRegistryAbi, eventName: "SyncSettled", logs: receipt.logs }).length > 0) {
          const writeOff = shortfallOf(settle.batch, settle.cuts, receipt);
          if (writeOff !== null) options.onWriteOff?.(writeOff);
        }
      }
      landed = await readLanded();
    }
    state.sent = null;
  }

  // At the floor, like the reads: an endpoint behind the batch that just landed would answer `BadSyncSeq`.
  const simulate = (data: Hex) =>
    atFloor(chain, (pin) => chain.publicClient.call({ account: settler.account.address, to: registry, data, ...pin }));
  const revertOf = (error: unknown) =>
    isVerdict(error) ? decodeRevert(error, [jobRegistryAbi as Abi]).reason : null;

  /** Sends `data`, waits for its receipt and requires `event`; `null` when no receipt came in time. */
  const send = async (
    seq: bigint,
    data: Hex,
    event: "SyncProposed" | "SyncSettled",
    settle?: { batch: SyncBatch; cuts: readonly bigint[] },
  ) => {
    const hash = await settler.wallet.sendTransaction({ account: settler.account, chain: chain.chain, to: registry, data });
    state.sent = settle === undefined ? { seq, hash } : { seq, hash, settle };
    let receipt: TransactionReceipt;
    try {
      receipt = await chain.publicClient.waitForTransactionReceipt({
        hash,
        timeout: options.receiptTimeoutMs ?? SYNC_RECEIPT_TIMEOUT_MS,
      });
    } catch {
      return null;
    }
    state.sent = null;
    chain.saw(receipt.blockNumber);
    // R29: a mined transaction is not proof of the effect. The event is.
    if (receipt.status !== "success" || parseEventLogs({ abi: jobRegistryAbi, eventName: event, logs: receipt.logs }).length === 0) {
      throw new Error(`sync batch ${seq} transaction ${hash} was mined without ${event}`);
    }
    return receipt;
  };

  // Charges keep arriving while a pass waits on receipts: it stamps one batch,
  // and another only while the last one stamped was full.
  let stampMore = true;
  for (;;) {
    const epoch = await readEpoch();
    const seqs = await unlandedBatches(deps.db, landed);
    seqs.forEach((seq, index) => {
      if (seq !== landed + 1n + BigInt(index)) {
        throw new Error(
          `sync batch ${seq} is stamped but the chain's syncSeq is ${landed}: batch ${landed + 1n + BigInt(index)} ` +
            "is missing, so no batch after it can land",
        );
      }
    });

    let reread = false;
    for (const seq of seqs) {
      let batch = await readBatch(deps.db, seq);
      if (batch === null) {
        // Its rows went settled since the list: the index applied `SyncSettled(seq)`.
        landed = await readLanded();
        if (landed >= seq) {
          reread = true;
          break;
        }
        throw new Error(`sync batch ${seq} is stamped and has no rows`);
      }
      const expected = batchHash(batch);
      const proposal = await readProposal(seq);

      // Ours and live: this batch, proposed since the settler was last set.
      if (proposal.hash !== expected || proposal.epoch !== epoch) {
        if (proposal.hash !== zeroHash && proposal.hash !== expected && proposal.epoch === epoch) {
          options.onForeign?.({ seq, hash: proposal.hash, expected });
        }
        let proofs = new Map<string, SyncProof>();
        if (batch.debits.length > 0) {
          // The chain's clock at the block the simulation runs at, which `proposeSync`
          // checks each proof's expiry against from both sides.
          const { timestamp } = await atFloor(chain, (pin) => chain.publicClient.getBlock(pin));
          const owners = batch.debits.map((debit) => debit.owner);
          proofs = await proofsFor(
            deps.db,
            owners,
            timestamp + SYNC_PROOF_MARGIN_SECS,
            timestamp + deps.syncConsent + SYNC_EXPIRY_SLACK_SECS,
          );
          const unproven = owners.filter((owner) => !proofs.has(owner.toString("hex")));
          if (unproven.length > 0) {
            await writeOffOwners(deps.db, seq, unproven);
            const moved = await readNetted(deps.db, seq);
            if (moved === null) throw new Error(`sync batch ${seq} lost its rows while its owners were written off`);
            batch = moved.batch;
            if (moved.writeOff !== null) options.onWriteOff?.(moved.writeOff);
          }
        }
        const data = proposeData(batch, proofs);
        try {
          await simulate(data);
        } catch (error) {
          const reason = revertOf(error);
          // Landed or proposed since the read: a twin sent before a restart.
          if (reason === "BadSyncSeq" || reason === "SyncAlreadyProposed") {
            landed = await readLanded();
            reread = true;
            break;
          }
          // A signer's clock ahead of the chain's: the proof becomes valid as the chain catches up.
          if (reason === "ExpiryTooFar") return result(seq);
          throw error;
        }
        if ((await send(seq, data, "SyncProposed")) === null) return result(seq);
        proposed.push(seq);
        // Its due time is its block's, which only the chain knows.
        if (seq === landed + 1n) nameDue((await readProposal(seq)).at + deps.syncDelay);
        continue;
      }

      if (seq !== landed + 1n) continue;
      const due = proposal.at + deps.syncDelay;
      if (BigInt(Math.floor(Date.now() / 1000)) < due) {
        nameDue(due);
        continue;
      }

      let cuts = batch.credits.map(() => 0n);
      try {
        await simulate(settleData(batch, cuts));
      } catch (error) {
        const reason = revertOf(error);
        // Landed since the read: a twin of this batch, sent before a restart.
        if (reason === "BadSyncSeq") {
          landed = await readLanded();
          reread = true;
          break;
        }
        // Due by this clock and not yet by the chain's: the retry takes it.
        if (reason === "SyncNotDue") return result(seq);
        if (reason !== "CreditsExceedDebits") throw error;
        const written = writeOffShort(
          batch,
          await debitableOf(chain, registry, batch),
          await batchCharges(deps.db, seq),
          "short",
        );
        if (written === null) throw error;
        cuts = batch.credits.map((credit, index) => credit.amount - written.batch.credits[index]!.amount);
        // Once: a batch that still reverts ends the pass, and the next one reads again.
        await simulate(settleData(batch, cuts));
      }
      const receipt = await send(seq, settleData(batch, cuts), "SyncSettled", { batch, cuts });
      if (receipt === null) return result(seq);
      const writeOff = shortfallOf(batch, cuts, receipt);
      if (writeOff !== null) options.onWriteOff?.(writeOff);
      settled.push(seq);
      landed = seq;
    }
    if (reread) continue;
    if (!stampMore) return result(null);

    const next = (seqs.length === 0 || seqs.at(-1)! < landed ? landed : seqs.at(-1)!) + 1n;
    const owners = await stampBatch(deps.db, next, maxOwners);
    if (owners === 0) return result(null);
    stampMore = owners >= maxOwners;
  }
}

/** What `settleSync` can take from each of the batch's owners, its balance, at one block, keyed by lower-case hex. */
async function debitableOf(chain: Chain, registry: Hex, batch: SyncBatch): Promise<Map<string, bigint>> {
  const balances = await atFloor(chain, (pin) =>
    Promise.all(
      batch.debits.map((line) =>
        // R77-off-request-path: a keeper read with no caller, whose failure ends the pass and is reported.
        chain.publicClient.readContract({
          address: registry,
          abi: jobRegistryAbi,
          functionName: "balanceOf",
          args: [getAddress(`0x${line.owner.toString("hex")}`)],
          ...pin,
        }),
      ),
    ),
  );
  return new Map(batch.debits.map((line, index) => [line.owner.toString("hex"), BigInt(balances[index]!)]));
}

/** The shortfall a landed batch took, read from its own `SyncDebited` logs; `null` when every debit was taken whole. */
function shortfallOf(batch: SyncBatch, cuts: readonly bigint[], receipt: TransactionReceipt): WriteOff | null {
  const taken = new Map(
    parseEventLogs({ abi: jobRegistryAbi, eventName: "SyncDebited", logs: receipt.logs }).map((log) => [
      log.args.owner.toLowerCase(),
      log.args.amount,
    ]),
  );
  const short = batch.debits
    .map((line) => ({ owner: line.owner, owed: line.amount, debited: taken.get(`0x${line.owner.toString("hex")}`) ?? 0n }))
    .filter((entry) => entry.debited < entry.owed);
  if (short.length === 0) return null;
  const gap = short.reduce((sum, entry) => sum + entry.owed - entry.debited, 0n);
  const cut = cuts.reduce((sum, value) => sum + value, 0n);
  return {
    seq: batch.seq,
    cause: "short",
    short,
    gap,
    feesAbsorbed: gap - cut,
    cuts: batch.credits
      .map((credit, index) => ({ providerId: credit.providerId, cut: cuts[index]! }))
      .filter((entry) => entry.cut > 0n),
  };
}

/**
 * Where a sent transaction stands: the block it was mined in, `null` while it
 * is pending, or `undefined` when the endpoint no longer knows it (dropped).
 */
async function minedIn(chain: Chain, hash: Hex): Promise<bigint | null | undefined> {
  try {
    return (await chain.publicClient.getTransaction({ hash })).blockNumber;
  } catch (error) {
    if ((error as { name?: string }).name === "TransactionNotFoundError") return undefined;
    throw error;
  }
}

/**
 * The keeper on a timer, shaped like the others: an exported `tick` so tests
 * drive passes deterministically, a re-entrancy guard because a pass waits on
 * receipts, and `unref` so housekeeping never holds a SIGTERM open.
 *
 * `tick` reports a failed pass to `onError` and answers `null`, and it never
 * rejects: a pass that fails or leaves a batch waiting schedules the next one
 * {@link SYNC_RETRY_MS} later, doubling to {@link SYNC_RETRY_MAX_MS}, and a pass
 * that ends clean resets it. A tick refused because a pass is running is no
 * failure and schedules nothing.
 *
 * A pass that leaves the next batch proposed and not yet due sets one more
 * pass for the moment it is. A proposal is mined a moment after the pass that
 * sent it began, so the interval's own pass `syncDelay` later arrives just
 * short of it and would leave the batch for a whole interval more.
 */
export function startSyncSettleKeeper(
  deps: SyncSettleDeps,
  onError: (error: unknown) => void,
  onWriteOff: (writeOff: WriteOff) => void,
  onForeign: (proposal: ForeignProposal) => void,
): { stop: () => void; tick: () => Promise<SyncSettleTick | null> } {
  const state: SyncSettleState = { sent: null };
  const settler = deps.chain === null ? null : settlerOf(deps.chain, deps.config.settlerKey);
  let running = false;
  let stopped = false;
  let failures = 0;
  let retry: NodeJS.Timeout | null = null;
  let wake: NodeJS.Timeout | null = null;
  // The wake fired while a pass was running: that pass read the batch before it was due.
  let missed = false;

  const cancelWake = () => {
    if (wake !== null) clearTimeout(wake);
    wake = null;
  };
  const wakeAt = (due: bigint) => {
    cancelWake();
    if (stopped) return;
    wake = setTimeout(
      () => {
        wake = null;
        if (running) missed = true;
        else void tick();
      },
      Math.max(0, Number(due) * 1000 - Date.now()) + SYNC_DUE_SLACK_MS,
    );
    wake.unref();
  };
  const cancelRetry = () => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
  };
  const scheduleRetry = () => {
    cancelRetry();
    if (stopped) return;
    const delay = Math.min(SYNC_RETRY_MS * 2 ** failures, SYNC_RETRY_MAX_MS);
    failures += 1;
    retry = setTimeout(() => {
      retry = null;
      void tick();
    }, delay);
    retry.unref();
  };

  const tick = async (): Promise<SyncSettleTick | null> => {
    if (running || settler === null) return null;
    running = true;
    let result: SyncSettleTick | null;
    try {
      result = await syncSettleTick(deps, settler, state, { onWriteOff, onForeign, onDue: wakeAt });
    } catch (error) {
      onError(error);
      result = null;
    } finally {
      running = false;
    }
    if (result === null || result.waiting !== null) {
      scheduleRetry();
    } else {
      failures = 0;
      cancelRetry();
    }
    if (missed) {
      missed = false;
      if (!stopped) void tick();
    }
    return result;
  };

  const timer = setInterval(() => void tick(), deps.config.sync.settleIntervalSecs * 1000);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      cancelRetry();
      cancelWake();
    },
    tick,
  };
}
