import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  http,
  shouldThrow,
  type Chain as ViemChain,
  type Hex,
  type PublicClient,
  type ReadContractReturnType,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { jobRegistryAbi } from "../abi/jobRegistry.js";
import { providerRegistryAbi } from "../abi/providerRegistry.js";
import { viewRead } from "../api/chain-failure.js";
import type { Address, Addresses, Config } from "../config.js";
import { causeChain } from "./revert.js";

/**
 * How long a JobRegistry config read is served from memory. These values change
 * by governance transaction, not by the block, so a short TTL costs one
 * `eth_call` a minute and removes one per request.
 */
export const CHAIN_PARAMS_TTL_MS = 60_000;

/**
 * How long the relayer trusts its own next-nonce over a lower `pending` count from
 * the RPC. Long enough to cover a load-balanced endpoint's lag between nodes (a
 * few blocks), short enough that a dropped transaction's gap heals on its own.
 */
export const NONCE_HINT_MS = 30_000;

/** The header fields the indexer reads. */
export interface Header {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  logsBloom: Hex;
}

const headerOf = (block: {
  number: bigint | null;
  hash: Hex | null;
  parentHash: Hex;
  logsBloom: Hex | null;
}): Header => {
  if (block.number === null || block.hash === null || block.logsBloom === null) {
    throw new Error("the endpoint answered a pending block for a mined one");
  }
  return { number: block.number, hash: block.hash, parentHash: block.parentHash, logsBloom: block.logsBloom };
};

/** The node's handle on the chain: a reader, a signer, and the head. */
export interface Chain {
  publicClient: PublicClient;
  walletClient: WalletClient;
  /** The relayer. Pays gas for every relayed op. */
  account: PrivateKeyAccount;
  chain: ViemChain;
  /**
   * The chain's own answer to `latest`, resolved on every call. See {@link headBlockOf}.
   * Raises {@link floor} to the answer.
   */
  headBlock(): Promise<bigint>;
  /**
   * The `latest` header in one read: what the indexer needs to advance, link
   * and skip a block. Raises {@link floor} to its number.
   */
  head(): Promise<Header>;
  /**
   * The newest block this node holds proof of: a receipt it waited for, or a
   * head it polled. `0n` until either has happened. See {@link atFloor}.
   */
  floor(): bigint;
  /** Raise the floor to `block`; lower values are ignored. */
  saw(block: bigint): void;
  /**
   * `waitForTransactionReceipt`, and the floor raised to the receipt's block.
   *
   * Every receipt this node waits for goes through here rather than through the
   * public client, so a read that follows a relay can never be served from a
   * block older than the one the relay landed in.
   */
  receipt(hash: Hex, timeoutMs: number): Promise<TransactionReceipt>;
  /**
   * The hash of one block, by number.
   *
   * The indexer's reorg guard is the caller: a block number is not an identity
   * on a chain that can be replaced, and the hash is.
   */
  blockHash(block: bigint): Promise<Hex>;
  /** One block's header, by number. */
  header(block: bigint): Promise<Header>;
  /**
   * Signs and broadcasts one transaction from the relayer account — **one at a
   * time, process-wide** (R66).
   *
   * The relayer account is the node's scarce resource, and its transaction
   * nonce is a single counter. `sendTransaction` reads
   * `eth_getTransactionCount` at `pending` and signs immediately after, so two
   * calls that overlap read the *same* count and sign two transactions carrying
   * the *same* nonce: only one can ever mine, and if the fees differ the second
   * silently **replaces** the first — relaying an op the caller never asked to
   * have relayed. Measured before this existed: two concurrent relays, two
   * different jobs, both signed with nonce 7.
   *
   * Serialising here rather than at a route is deliberate. The queues in
   * `routes/ops.ts` are keyed by the *contract's* subject — a job, a provider —
   * and answer a different question ("is this op racing another op?"). This one
   * is keyed by nothing, because there is exactly one relayer account per
   * process and it is what everything contends for.
   *
   * **Bounded, in depth and in wait, since R76.** R71 left this queue unbounded
   * on the argument that admission control adds no capacity — true, and beside
   * the point once the queue has callers that are not paying for their place in
   * it. R71 named its own reopen condition (*"a second caller of `relay`
   * appears"*); Task 9 tripped it with `POST /v1/jobs` and measured **50
   * concurrent posts of distinct `job_id`s → 50 admitted relays**, the
   * per-subject `429` no help because a burst across distinct subjects takes
   * distinct keys. Task 10's ask publisher is the third caller and the first
   * whose concurrency is set by the **provider set** rather than by a caller who
   * pays.
   *
   * Latency here is `queue_position × send_RTT`; measured against a transport
   * with a realistic round trip: 50 concurrent relays at 20 ms give p50 576 ms /
   * max 1.16 s, 100 at 50 ms give p50 2.67 s / max 5.35 s, 200 at 50 ms give
   * p50 5.34 s / max 10.7 s — linear, as one serial resource must be. So:
   *
   *   * **`config.relayMaxDepth`** (`RELAY_MAX_DEPTH`, default 32) bounds
   *     how many entries may be admitted at once. At the measured 50 ms RTT that
   *     caps the wait at 1.6 s, inside the doors' own 60 s receipt budget and
   *     under the 2.67 s p50 R71 measured at N=100. Past it this rejects
   *     immediately with {@link RelayUnavailableError} `relay_queue_full`, which
   *     every door answers `503 relay_unavailable`, retryable, through
   *     `sendFailure`'s relayer envelope — **never a `400`**: a full queue is the
   *     node's condition, not the caller's fault.
   *   * **`config.relayQueueTimeoutMs`** (`RELAY_QUEUE_TIMEOUT_MS`, default
   *     10 000) bounds how long one entry may **wait**. `RECEIPT_TIMEOUT_MS`
   *     covers only the receipt, *outside* this queue, so without a deadline a
   *     request could burn its entire budget having never been sent. The
   *     deadline is disarmed the instant the entry's turn arrives: it bounds the
   *     wait and never the send, because abandoning a send already on the wire
   *     would answer "retryable" for a transaction that may mine — the one
   *     answer that must never be given (cf. `504 receipt_timeout`, which is
   *     deliberately *not* retryable for the same reason).
   *
   * An abandoned entry keeps its place in the tail and sends nothing when it
   * gets there, so ordering is untouched and no nonce is consumed.
   *
   * The bound that is still missing, stated plainly: this rations one relayer
   * account and adds no throughput. The only change that adds throughput is a
   * second relayer key — a second nonce sequence and a second queue.
   *
   * `gas` is optional: viem estimates one when it is absent. The op door passes
   * the estimate it took at the node's floor, so the broadcast does not
   * re-estimate against a lagging endpoint.
   */
  relay(request: { to: Address; data: Hex; gas?: bigint }): Promise<Hex>;
}

/**
 * The relayer queue refused this relay, and it is the **node's** condition
 * rather than a verdict on anything the caller signed (R76).
 *
 * A distinct class because `sendFailure`'s discrimination is built on JSON-RPC
 * evidence — a numeric `code` in the `cause` chain, revert data, the endpoint's
 * wording — and this failure never reached an endpoint at all. Without a class
 * to recognise it, a queue refusal would fall into the "nothing answered" branch
 * and be reported as `chain_unreachable`, sending an operator to look at an RPC
 * endpoint that is perfectly healthy.
 */
export class RelayUnavailableError extends Error {
  constructor(
    /** Which bound refused it. Travels to the caller as `error.code`. */
    readonly code: "relay_queue_full" | "relay_queue_timeout",
    message: string,
  ) {
    super(message);
    this.name = "RelayUnavailableError";
  }
}

/** Anything that can read the chain — a bare public client or a whole {@link Chain}. */
export type ChainReader = PublicClient | Chain;

const readerOf = (reader: ChainReader): PublicClient =>
  "publicClient" in reader ? reader.publicClient : reader;

function relayerAccount(relayerKey: string): PrivateKeyAccount {
  // Validated here rather than in the config loader because this is where the
  // shape actually matters. The key itself never appears in the message.
  if (!/^0x[0-9a-fA-F]{64}$/.test(relayerKey)) {
    throw new Error("RELAYER_KEY must be a 0x-prefixed 32-byte hex private key");
  }
  return privateKeyToAccount(relayerKey as `0x${string}`);
}

/**
 * The head this node indexes at: `latest`.
 *
 * Base has one sequencer and 2 s blocks; `safe` trails by minutes and finality by ~20, and a
 * client polls its job row to a terminal status, so either would be added to every job. The price
 * of `latest` is that a reorg is possible, which the indexer's block-hash guard turns into a
 * stopped, not-ready node rather than a silently wrong projection.
 *
 * `cacheTime: 0` because every caller of this wants the head now: viem otherwise
 * serves `getBlockNumber` from a cache whose default is the client's polling
 * interval, and a readiness answer built on a cached head measures the cache.
 */
export async function headBlockOf(reader: ChainReader): Promise<bigint> {
  return readerOf(reader).getBlockNumber({ cacheTime: 0 });
}

/** How often one endpoint's failures are reported. */
const RPC_FAILURE_LOG_MS = 60_000;

/**
 * The transport over `urls`, in order: a request the first endpoint fails is
 * sent to the next, and the caller sees an error only when the last one fails
 * too. An answer that is the contract's own (a revert) is not a failure of the
 * endpoint and is not sent on.
 *
 * Every request starts at the first endpoint, so one that is out of quota costs
 * a refused call per request until it is removed from the list or works again.
 * That is why its failures are logged: at most one line a minute per endpoint,
 * naming the host and an HTTP status or the endpoint's JSON-RPC code and message.
 *
 * **No error that leaves this transport carries an endpoint's key.** An
 * endpoint's URL is its key, and viem writes the full URL into every transport
 * error (`URL: …` in the message, the `url` property, the stack), which is then
 * logged whole by a dozen callers, sent to Sentry, and quoted in a response
 * body. An error page can echo the request path too. So every error is rewritten
 * here, once, before any caller sees it: each configured URL becomes its origin,
 * and every piece of a configured URL's path, query and credentials becomes
 * `<key>`, in the error's text and in the `data` an endpoint attached to it.
 */
export function rpcTransport(urls: readonly string[]): Transport {
  // The URL as configured and as viem prints it (`URL.href`: host in lower case, default port dropped).
  const origins = urls.flatMap((url) => {
    const { href, origin } = new URL(url);
    return [[url, origin], [href, origin]] as const;
  });
  const secrets = urls
    .flatMap((url) => {
      const { pathname, search, username, password } = new URL(url);
      return [...pathname.split("/"), ...search.slice(1).split(/[&=]/), username, password];
    })
    .filter((piece) => piece.length >= 8);
  const keyless = (text: string): string => {
    let out = text;
    for (const [url, origin] of origins) out = out.replaceAll(url, origin);
    for (const secret of secrets) out = out.replaceAll(secret, "<key>");
    return out;
  };
  /** `data` of a JSON-RPC error is the endpoint's to fill: revert bytes, or an object that can echo the path. */
  const keylessData = (value: unknown, depth = 0): unknown => {
    if (typeof value === "string") return keyless(value);
    if (typeof value !== "object" || value === null || depth === 6) return value;
    if (Array.isArray(value)) return value.map((item) => keylessData(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, keylessData(item, depth + 1)]));
  };
  /** Rewrites the error and its causes in place; `Reflect.set` so a frozen one cannot make this throw. */
  const scrubbed = (error: unknown): unknown => {
    let node: unknown = error;
    for (let depth = 0; typeof node === "object" && node !== null && depth < 10; depth++) {
      const fields = node as Record<string, unknown>;
      for (const key of ["message", "stack", "details", "shortMessage", "url"]) {
        const value = fields[key];
        if (typeof value === "string") Reflect.set(fields, key, keyless(value));
      }
      const meta = fields.metaMessages;
      if (Array.isArray(meta)) {
        Reflect.set(fields, "metaMessages", meta.map((line) => (typeof line === "string" ? keyless(line) : line)));
      }
      if (fields.data !== undefined) Reflect.set(fields, "data", keylessData(fields.data));
      node = fields.cause;
    }
    return error;
  };
  const endpoint = (url: string): Transport => (parameters) => {
    const built = http(url)(parameters);
    return {
      ...built,
      request: async (args, options) => {
        try {
          return await built.request(args, options);
        } catch (error) {
          throw scrubbed(error);
        }
      },
    };
  };

  const failover = fallback(urls.map(endpoint));
  const reported = new Map<string, { at: number; failed: number }>();
  const reason = (error: Error): string => {
    const { status, code, details } = error as { status?: unknown; code?: unknown; details?: unknown };
    if (typeof status === "number") return `HTTP ${status}`;
    if (typeof code !== "number" || typeof details !== "string") return error.name;
    return `${code} ${details.replace(/https?:\/\/\S+/g, "<url>")}`;
  };

  return (parameters) => {
    const built = failover(parameters);
    built.value?.onResponse(({ status, error, method, transport }) => {
      if (status !== "error" || shouldThrow(error)) return;
      const host = new URL((transport.value as { url: string }).url).host;
      const seen = reported.get(host) ?? { at: 0, failed: 0 };
      seen.failed += 1;
      if (Date.now() - seen.at >= RPC_FAILURE_LOG_MS) {
        console.warn(`rpc: ${host} failed ${seen.failed} request(s), last ${method}: ${reason(error)}`);
        seen.at = Date.now();
        seen.failed = 0;
      }
      reported.set(host, seen);
    });
    return built;
  };
}

/**
 * Builds the chain handle from configuration.
 *
 * `transport` exists so unit tests can drive this over a canned handler; in
 * production it is left out and {@link rpcTransport} over `config.rpcUrls` is used.
 */
export function makeChain(config: Config, transport?: Transport): Chain {
  const chain = defineChain({
    id: config.addresses.chainId,
    name: "vorq",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: config.rpcUrls } },
  });

  const account = relayerAccount(config.relayerKey);
  const wire = transport ?? rpcTransport(config.rpcUrls);

  // `cacheTime: 0`, and it is load-bearing. viem caches `getBlockNumber` for
  // `cacheTime`, which **defaults to `pollingInterval` (4000 ms)** — so the
  // default client answers "what block is it?" with a number up to four seconds
  // old. Measured on the e2e chain at 0.45 s blocks: six blocks behind.
  //
  // `reconcileJob` pins its `getJob` read to that number, and it is the one read
  // whose entire purpose is to serve chain truth *inside* the finality window.
  // Cached, it reported `found: false` for a job this node had relayed and
  // received a receipt for two milliseconds earlier — a `404` on a live job from
  // the mechanism built to prevent exactly that. `found: false` also DELETEs the
  // row, so on the refusal-hook path a stale answer can drop a live one.
  //
  // Set here rather than at the call site: the call site's own docblock already
  // budgets "one `eth_blockNumber` + one `eth_call`" per miss, so a fresh read is
  // what every reader of this code already believes happens, and a second call
  // site would silently inherit the stale default.
  const publicClient = createPublicClient({
    chain,
    transport: wire,
    cacheTime: 0,
  }) as PublicClient;
  const walletClient = createWalletClient({ account, chain, transport: wire });

  // One tail per relayer account, and there is one account per process. The
  // whole of `sendTransaction` runs inside the queue — the nonce read is part of
  // signing, so serialising only the broadcast would leave the collision exactly
  // where it was.
  let tail: Promise<unknown> = Promise.resolve();
  // The nonce after the last transaction this process broadcast, and when. A
  // load-balanced RPC can answer the next send's `pending` count from a node that
  // has not seen the previous broadcast yet; it then signs a nonce already used
  // and the endpoint refuses it ("nonce too low"), measured on Base mainnet
  // 2026-11-18 on two concurrent posts. So the send takes the higher of this and
  // the RPC's count. The hint expires after NONCE_HINT_MS, and is cleared when a
  // receipt wait fails: a transaction the network dropped would otherwise leave
  // every later send stuck behind its gap.
  let nextNonce: { value: number; at: number } | undefined;
  // Entries admitted and still owned by a caller. Decremented on every exit —
  // sent, refused or abandoned — so a burst cannot leak the queue shut (R76).
  let depth = 0;

  const relay = async ({
    to,
    data,
    gas,
  }: {
    to: Address;
    data: Hex;
    gas?: bigint;
  }): Promise<Hex> => {
    if (depth >= config.relayMaxDepth) {
      throw new RelayUnavailableError(
        "relay_queue_full",
        `${depth} relays are already queued on the relayer account ` +
          `(RELAY_MAX_DEPTH=${config.relayMaxDepth}); retry shortly`,
      );
    }
    depth += 1;

    try {
      // "waiting" is the only state the deadline may fire in. Once the entry's
      // turn arrives the timer is cleared and the send runs to completion: a
      // transaction on the wire must never be answered retryably.
      let state: "waiting" | "sending" | "abandoned" = "waiting";

      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (state !== "waiting") return;
          state = "abandoned";
          reject(
            new RelayUnavailableError(
              "relay_queue_timeout",
              `waited ${config.relayQueueTimeoutMs} ms for the relayer account without being ` +
                "sent (RELAY_QUEUE_TIMEOUT_MS); nothing was broadcast, retry shortly",
            ),
          );
        }, config.relayQueueTimeoutMs);
        // Never hold the process open past SIGTERM for a timer that only bounds
        // a wait.
        timer.unref?.();
      });

      // `.then(fn, fn)`: the queue advances whether the transaction in front was
      // broadcast or refused. A tail that stalls on the first failure would wedge
      // every later relay, and a rejected tail nobody handles takes the process
      // down.
      const send = async (): Promise<Hex | undefined> => {
        // The abandoned entry still takes its turn and sends nothing, so the
        // ordering of everything behind it is untouched and no nonce is spent.
        if (state === "abandoned") return undefined;
        state = "sending";
        clearTimeout(timer);
        const pending = await publicClient.getTransactionCount({
          address: account.address,
          blockTag: "pending",
        });
        const hint =
          nextNonce !== undefined && Date.now() - nextNonce.at < NONCE_HINT_MS ? nextNonce.value : 0;
        const nonce = Math.max(pending, hint);
        const hash = await walletClient.sendTransaction({ account, chain, to, data, gas, nonce });
        // Advanced only once the endpoint took the transaction: a send refused
        // before broadcast spent no nonce.
        nextNonce = { value: nonce + 1, at: Date.now() };
        return hash;
      };
      const run = tail.then(send, send);
      tail = run.then(
        () => undefined,
        () => undefined,
      );

      // `race` attaches a handler to both, so neither an abandoned `run` nor an
      // unraced `deadline` can become an unhandled rejection.
      return (await Promise.race([run, deadline])) as Hex;
    } finally {
      depth -= 1;
    }
  };

  let floor = 0n;
  const saw = (block: bigint): void => {
    if (block > floor) floor = block;
  };

  return {
    publicClient,
    walletClient,
    account,
    chain,
    headBlock: async () => {
      const head = await headBlockOf(publicClient);
      saw(head);
      return head;
    },
    head: async () => {
      const header = headerOf(await publicClient.getBlock({ blockTag: "latest" }));
      saw(header.number);
      return header;
    },
    floor: () => floor,
    saw,
    receipt: async (hash, timeoutMs) => {
      let receipt;
      try {
        receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs });
      } catch (err) {
        nextNonce = undefined;
        throw err;
      }
      saw(receipt.blockNumber);
      return receipt;
    },
    blockHash: async (block) => (await publicClient.getBlock({ blockNumber: block })).hash,
    header: async (block) => headerOf(await publicClient.getBlock({ blockNumber: block })),
    relay,
  };
}

/** Where a pinned read looks: the node's floor, or `latest` before it has one. */
export type BlockPin = { blockNumber: bigint } | { blockTag: "latest" };

/**
 * How long a read pinned at the floor waits for a lagging endpoint to reach it:
 * `FLOOR_RETRIES × FLOOR_RETRY_MS`, 3 s — one and a half Base blocks.
 */
const FLOOR_RETRIES = 6;
const FLOOR_RETRY_MS = 500;

/** The endpoint does not have the pinned block yet: `-32001 block not found`, in every spelling seen. */
export function missingBlock(error: unknown): boolean {
  return causeChain(error).some(
    (node) =>
      node.code === -32001 ||
      /block not found|header not found|unknown block/i.test(String(node.message ?? node.details ?? "")),
  );
}

/**
 * Read at the node's floor, not at `latest`.
 *
 * **Measured on Base Sepolia through Infura, 2026-09-23:** the claim relay
 * waited for its receipt and answered `201`; the daemon's `/release` arrived
 * 10 ms later and `getJob` at `latest` answered the pre-claim state, so the
 * DEK was refused (`409 not_claimed`), the fail report was refused for the
 * same reason, and the job sat claimed until reclaim. A load-balanced endpoint
 * is many nodes, and `latest` is whichever one answers — the receipt came from
 * one that had the block, the read from one that did not yet.
 *
 * So a **state read** that authorises or refuses against this node's own
 * receipts — `getJob` behind `/release`, the views behind `/evm/simulate/claim`
 * — is pinned to the newest block this node has proof of (a receipt it waited
 * for, or a head it polled). A node that has the block answers the state at it;
 * a node that does not answers `-32001 block not found`, and the read is asked
 * again for up to {@link FLOOR_RETRIES} attempts rather than served stale.
 * Anything else is thrown unchanged, for the caller's own classification.
 *
 * The `/evm/ops` simulate is pinned here too — its ops follow this node's own
 * receipts (a settle its claim, a claim the owner's deposit). `claim`'s
 * `ExpiryTooFar` is the one timestamp check that tightens at an older block; see
 * `simulateThenRelay` for why that is accepted.
 *
 * Before the first head poll or receipt the floor is `0n` and the read goes to
 * `latest`, because there is nothing yet to be consistent with.
 */
export async function atFloor<T>(chain: Chain, read: (at: BlockPin) => Promise<T>): Promise<T> {
  const floor = chain.floor();
  if (floor === 0n) return read({ blockTag: "latest" });
  return atBlock(floor, read);
}

/** One read pinned at `block`, asked again while a lagging endpoint has not reached it. */
async function atBlock<T>(block: bigint, read: (at: BlockPin) => Promise<T>): Promise<T> {
  const at: BlockPin = { blockNumber: block };
  for (let attempt = 1; ; attempt++) {
    try {
      return await read(at);
    } catch (error) {
      if (attempt >= FLOOR_RETRIES || !missingBlock(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, FLOOR_RETRY_MS));
    }
  }
}

/**
 * {@link atFloor}, remembered for as long as the floor stands.
 *
 * State at a fixed block never changes, so a read keyed by `(block, key)` is
 * exact for every caller at that block — no TTL, no staleness. What it saves is
 * the burst: a provider claiming a batch asks `/evm/simulate/claim` once per
 * line, and every one of those answers reads the same owner balance and the
 * same provider gates at the same floor. One `eth_call` per distinct read per
 * block, concurrent misses sharing it. The memo holds the current floor's
 * entries only and drops them when the floor moves; a failed read is not
 * remembered. Before the first floor (`0n`) reads go to `latest`, which is not
 * a fixed state, and are never remembered.
 */
export function floorMemo(): <T>(
  chain: Chain,
  key: string,
  read: (at: BlockPin) => Promise<T>,
) => Promise<T> {
  let block = 0n;
  let entries = new Map<string, Promise<unknown>>();
  return <T>(chain: Chain, key: string, read: (at: BlockPin) => Promise<T>): Promise<T> => {
    const floor = chain.floor();
    if (floor === 0n) return read({ blockTag: "latest" });
    if (floor !== block) {
      block = floor;
      entries = new Map();
    }
    const hit = entries.get(key);
    if (hit !== undefined) return hit as Promise<T>;
    const run = atBlock(floor, read);
    const mine = entries;
    mine.set(key, run);
    run.catch(() => {
      if (mine.get(key) === run) mine.delete(key);
    });
    return run;
  };
}

// ---------------------------------------------------------------------------
// Cached JobRegistry config reads
// ---------------------------------------------------------------------------

/**
 * A single value refreshed at most once per TTL, with concurrent misses sharing
 * one upstream call. Without that sharing, a burst of requests arriving on a
 * cold or just-expired cell would each start their own `eth_call`. A contract
 * constant passes `Infinity`: read once, kept for the process.
 */
function cell<T>(load: () => Promise<T>, ttlMs = CHAIN_PARAMS_TTL_MS) {
  let cached: { value: T; expiresAt: number } | null = null;
  let inflight: Promise<T> | null = null;
  let epoch = 0;

  return {
    get(): Promise<T> {
      const hit = cached;
      if (hit && Date.now() < hit.expiresAt) return Promise.resolve(hit.value);
      if (inflight) return inflight;

      const startedAt = epoch;
      const run = load().then((value) => {
        // A bust that landed while this read was in flight means the value was
        // already stale when it arrived; storing it would defeat the very
        // re-check that called bust. The caller that started the read still
        // receives what it read.
        if (epoch === startedAt) {
          cached = { value, expiresAt: Date.now() + ttlMs };
        }
        return value;
      });
      inflight = run;
      // Release the slot on success and on failure alike, so a transient RPC
      // fault is retried on the next read instead of being latched forever.
      // Both branches are handled, so this derived promise never goes unhandled;
      // callers still observe `run`'s own rejection.
      const release = () => {
        if (inflight === run) inflight = null;
      };
      run.then(release, release);
      return run;
    },
    bust() {
      epoch++;
      cached = null;
      inflight = null;
    },
  };
}

/** The JobRegistry config the node needs at request time. */
export interface ChainParams {
  /** Protocol fee, in basis points. */
  feeBps(): Promise<number>;
  /** Flat gas fee the client funds on top of the cap. */
  gasFee(): Promise<bigint>;
  /** Flat fee taken from each deposit before the rest is credited. */
  depositFee(): Promise<bigint>;
  /** Fee recipient. Mutable on chain (R39) — read here, never from the addresses file. */
  treasury(): Promise<Address>;
  /** Whether an SLA of `secs` may be posted. */
  slaAllowed(secs: number): Promise<boolean>;
  /** `SYNC_CONSENT`: how long a sync call's consent lasts, seconds. */
  syncConsent(): Promise<bigint>;
  /** Drops every cached value but the constant `syncConsent`. Used for the re-check immediately before relaying. */
  bust(): void;
}

/**
 * Cached `eth_call` reads of the JobRegistry's configuration.
 *
 * This is the single source for these values. They are deliberately not
 * projected from their config events: the events exist for audit, and a
 * projection would add a second copy that can disagree with the chain.
 */
export function chainParams(reader: ChainReader, addresses: Addresses): ChainParams {
  const client = readerOf(reader);
  const at = { address: addresses.jobRegistry, abi: jobRegistryAbi } as const;

  // R77-off-request-path: every caller of these cells wraps them itself —
  // `post.ts`'s `configRead` and, for `feeBps`, the `viewRead` in
  // `routes/relay.ts` — so the failure is classified there. Nothing here
  // answers an HTTP request directly.
  const feeBps = cell(() => client.readContract({ ...at, functionName: "feeBps" }));
  // R77-off-request-path: as `feeBps` above — reached only through `configRead`.
  const gasFee = cell(() => client.readContract({ ...at, functionName: "gasFee" }));
  // R77-off-request-path: as `feeBps` above — every caller wraps it in a `viewRead`.
  const depositFee = cell(() => client.readContract({ ...at, functionName: "depositFee" }));
  // R77-off-request-path: as `feeBps` above — reached only through `configRead`.
  const treasury = cell(() => client.readContract({ ...at, functionName: "treasury" }));
  // R77-off-request-path: as `feeBps` above — the sync hold door, `GET /evm/chain` and
  // `GET /v1/sync/models` wrap it in a `viewRead`. A compile-time constant of the
  // contract, so a successful read is kept for the process, and a failed one is not.
  const syncConsent = cell(
    async () => BigInt(await client.readContract({ ...at, functionName: "SYNC_CONSENT" })),
    Infinity,
  );

  // One cell per `secs`: the answer differs per value, and the set of SLAs a
  // node is asked about is small and bounded by what providers actually list.
  const sla = new Map<number, ReturnType<typeof cell<boolean>>>();
  const slaCell = (secs: number) => {
    let existing = sla.get(secs);
    if (!existing) {
      // The on-chain view is `allowedSla`; the setter and event are spelled
      // `setSlaAllowed`/`SlaAllowedChanged`. The name here follows the caller's
      // vocabulary, the ABI call follows the contract's.
      // R77-off-request-path: as the three cells above — `configRead` is the
      // only caller and it classifies the failure.
      existing = cell(() =>
        client.readContract({ ...at, functionName: "allowedSla", args: [secs] }),
      );
      sla.set(secs, existing);
    }
    return existing;
  };

  return {
    feeBps: () => feeBps.get(),
    gasFee: () => gasFee.get(),
    depositFee: () => depositFee.get(),
    treasury: () => treasury.get(),
    slaAllowed: (secs: number) => slaCell(secs).get(),
    syncConsent: () => syncConsent.get(),
    bust() {
      feeBps.bust();
      gasFee.bust();
      depositFee.bust();
      treasury.bust();
      // `syncConsent` is a constant: never stale, so never dropped.
      sla.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Authorisation reads — one per question, pinned to `latest`
// ---------------------------------------------------------------------------

/**
 * The three reads an authorisation decision is made from, in one place.
 *
 * They live here rather than in the module that happens to need them first
 * because more than one door asks these questions and a second implementation of
 * "what does the chain say about this job" is a second answer waiting to
 * disagree (R32). The plan asserted these already existed on the Plan 2 client;
 * they did not — `getJob` was inline in reconcile, `idOf` inline in
 * `resolveProviderId`, and `allowlistStatus` had never been read at all, only
 * projected from its events into Postgres.
 *
 * Two properties are shared by all three and both are load-bearing.
 *
 *   * **The block tag is `latest`, explicitly** (P18). Authorisation must see
 *     the chain as it is now, and a read whose answer is consumed and discarded
 *     inside one request carries none of the projection's reorg exposure — the
 *     book's guard against that is the indexer's, not this call's. At any
 *     trailing tag a provider that claimed a job seconds ago would be refused
 *     its own DEK for the length of the lag. The tag is written out rather than
 *     left to viem's default so the decision is visible at the call site instead
 *     of inherited.
 *   * **They are `viewRead`s** (R77). A storage getter on a frozen contract
 *     cannot revert when this node is configured correctly; when it does, the
 *     node is misconfigured or the endpoint is unwell, and neither is a verdict
 *     on the caller's request. Unwrapped, a dead endpoint would answer a
 *     provider `400 invalid_request, retryable=false` — a promise that its
 *     perfectly good request can never succeed.
 */

/** `getJob`'s return — found, id, state, cause, claimant and claim time — derived from the ABI. */
export type JobView = ReadContractReturnType<typeof jobRegistryAbi, "getJob">;

/**
 * The chain's own account of one job. `found = false` for a job it never had.
 *
 * Through a {@link Chain} the read is pinned at the node's floor (see
 * {@link atFloor}); a bare client reads `latest`, which is all it can know.
 */
export function getJob(reader: ChainReader, jobRegistry: Address, jobId: Hex): Promise<JobView> {
  const client = readerOf(reader);
  return viewRead("job_read", () => {
    const read = (at: BlockPin) =>
      client.readContract({
        address: jobRegistry,
        abi: jobRegistryAbi,
        functionName: "getJob",
        args: [jobId],
        ...at,
      });
    return "floor" in reader ? atFloor(reader, read) : read({ blockTag: "latest" });
  });
}

/**
 * The registry id an operator address holds, or `0n` for none.
 *
 * The identity comparison every authorisation here makes is **id equality**,
 * never address equality: an operator may be rotated, and the id is what
 * survives it.
 */
export async function idOf(
  reader: ChainReader,
  providerRegistry: Address,
  operator: Address,
): Promise<bigint> {
  const client = readerOf(reader);
  const id = await viewRead("provider_id_read", () =>
    client.readContract({
      address: providerRegistry,
      abi: providerRegistryAbi,
      functionName: "idOf",
      args: [operator],
      blockTag: "latest",
    }),
  );
  return BigInt(id);
}

/**
 * The curation allowlist status of one key: `0` never listed, `1` active, `2`
 * tombstoned.
 *
 * Read from the chain and **not** from the `allowlist` projection, deliberately.
 * The projection trails the head, and the decision this feeds — Task 5's
 * handover — is the one place where being a minute behind means handing key
 * material to an image curation has just revoked.
 */
export async function allowlistStatus(
  reader: ChainReader,
  providerRegistry: Address,
  key: Hex,
): Promise<number> {
  const client = readerOf(reader);
  const status = await viewRead("allowlist_status_read", () =>
    client.readContract({
      address: providerRegistry,
      abi: providerRegistryAbi,
      functionName: "allowlistStatus",
      args: [key],
      blockTag: "latest",
    }),
  );
  return Number(status);
}

// ---------------------------------------------------------------------------
// The boot-time soundness facts
// ---------------------------------------------------------------------------

/**
 * The two live JobRegistry facts the escrow's retention window depends on.
 *
 * A narrow port rather than a `Chain`, so `src/escrow/keys.ts` can assert the
 * soundness inequality against the chain without importing a chain client — the
 * key manager holds secrets and touches nothing else, and it should stay that
 * way. `assertEscrowSoundness` consumes this; {@link slaFacts} is the one
 * implementation, used by `main.ts` at boot and by the test that proves the node
 * refuses to start.
 */
export interface SlaFacts {
  /** `JobRegistry.MAX_EXPIRY`, in seconds. */
  maxExpirySeconds(): Promise<number>;
  /** `JobRegistry.allowedSla(secs)` — whether an order may name this SLA. */
  slaAllowed(secs: number): Promise<boolean>;
}

/**
 * {@link SlaFacts} against a real chain.
 *
 * Uncached, unlike {@link chainParams}'s cells, and not a `viewRead`: these run
 * once at boot, before anything is listening, and there is no caller to answer.
 * A failure here should propagate and stop the process — a node that could not
 * read `MAX_EXPIRY` has not proved its retention window is sound, and booting
 * anyway would be exactly the "a comment asserting soundness is not soundness"
 * failure P3 exists to close.
 */
export function slaFacts(reader: ChainReader, jobRegistry: Address): SlaFacts {
  const client = readerOf(reader);
  const at = { address: jobRegistry, abi: jobRegistryAbi, blockTag: "latest" } as const;

  return {
    // R77-off-request-path: this runs once at boot, before anything is
    // listening, and has no caller to answer — a failure stops the process,
    // which is the behaviour P3 asks for.
    maxExpirySeconds: async () =>
      Number(await client.readContract({ ...at, functionName: "MAX_EXPIRY" })),
    // R77-off-request-path: as `maxExpirySeconds` above — boot-time, no caller.
    slaAllowed: async (secs: number) =>
      await client.readContract({ ...at, functionName: "allowedSla", args: [secs] }),
  };
}
