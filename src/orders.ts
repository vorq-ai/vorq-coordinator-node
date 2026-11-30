import {
  getAddress,
  hashDomain,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import type { Address, Addresses } from "./config.js";
import type { Queryable } from "./db/db.js";

/**
 * The order, the quote and the exit terms — everything about a job's terms
 * that is arithmetic or EIP-712 rather than HTTP.
 *
 * Kept out of the route because every value here is a **restatement of a frozen
 * contract** (R32) and has to be checked against `JobRegistry.sol` line by line:
 * the `Order` typehash member order, the `jobId` preimage, the cap formula, the
 * `Terms` struct. A member renamed or reordered here recovers a different
 * address and the post is refused — a silent failure — so this file is written
 * against the contract source and the vendored ABI, never from memory, and
 * `test/api-post.test.ts` spells all four out again *literally* rather than
 * importing them, so a wrong order cannot agree with itself.
 */

// ---------------------------------------------------------------------------
// Constants, all of them the contract's own
// ---------------------------------------------------------------------------

/** `JobRegistry.RATE_SCALE`. Rates are per million units. */
export const RATE_SCALE = 1_000_000n;

/** `JobRegistry.MAX_EXPIRY`. An order may not commit escrow for longer (R24). */
export const MAX_EXPIRY_SECONDS = 86_400n;

/** `type(uint128).max` — the width of every rate on chain. */
export const UINT128_MAX = (1n << 128n) - 1n;

/**
 * 2^53 − 1, the largest cap quotable: a quote's amount is what a wallet may have
 * to deposit, and an atomic amount this node handles stays a safe integer.
 */
export const MAX_CAP = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The largest `sla_secs` this node will ask the chain about.
 *
 * A bound the chain does not have, and it exists because `chainParams.slaAllowed`
 * memoises **one cell per distinct `secs`** in a `Map` whose keys an
 * unauthenticated caller chooses: without this, a post door open to the internet
 * grows that map by one entry and costs one `eth_call` per request, across 2^32
 * distinct keys. The value is `MAX_EXPIRY` because a job's whole life is at most
 * `MAX_EXPIRY` seconds, so an SLA above it cannot be met inside any order this
 * node will accept. Governance *can* allow a larger SLA on chain and this node
 * would refuse it; raising this constant is the fix if that ever happens. Stated
 * plainly in the task report rather than argued to be unreachable.
 */
export const MAX_SLA_SECONDS = MAX_EXPIRY_SECONDS;

/** The one payment scheme this node quotes and accepts: EIP-3009 deposits. */
export const PAYMENT_SCHEME = "eip3009";

/**
 * The flat, chain-shaped terms of one order — the only order shape (no `input`,
 * no `enc`).
 *
 * **Exactly the members the order signature covers**, which is why `taskCid` is
 * not here any more. The CID is minted by the pin this node performs *after* the
 * signature is checked, so it is an argument of `claim`'s `Order` the node supplies (see
 * {@link taskCidHex}) and never a term. Leaving it in a struct whose whole
 * purpose is "what the client signed" is the silent drift this file exists to
 * prevent.
 */
export interface Terms {
  c: Hex;
  modelId: bigint;
  slaSecs: bigint;
  rateIn: bigint;
  rateOut: bigint;
  unitsIn: bigint;
  unitsOut: bigint;
  designated: bigint;
  expiresAt: bigint;
}

/** Raised when `cap` cannot be represented in `Job.cap` — the contract's `CapOverflow`. */
export class CapOverflowError extends Error {}

/**
 * `cap = max(1, ceilDiv(rateIn*unitsIn + rateOut*unitsOut, RATE_SCALE))`.
 *
 * `_atomicCharge`, restated in the same order. The `max(1, …)` is not a rounding
 * nicety: a zero-priced order still escrows the one-atomic-unit floor, so the
 * quote for a dust order is `1`, never `0`. All of it in `bigint` — the products
 * reach ~2^86 and a double would round them silently (R45, R46).
 */
export function capOf(terms: Pick<Terms, "rateIn" | "rateOut" | "unitsIn" | "unitsOut">): bigint {
  const raw = terms.rateIn * terms.unitsIn + terms.rateOut * terms.unitsOut;
  const ceiling = (raw + RATE_SCALE - 1n) / RATE_SCALE;
  const cap = ceiling === 0n ? 1n : ceiling;
  if (cap > MAX_CAP) {
    throw new CapOverflowError(
      `cap exceeds ${MAX_CAP}, the largest amount this API carries; lower the rates or the unit counts`,
    );
  }
  return cap;
}

/** The protocol fee on top of `base`, floored — `JobRegistry`'s `base * feeBps / 10000`. */
export function feeOf(base: bigint, feeBps: number): bigint {
  return (base * BigInt(feeBps)) / 10000n;
}

/**
 * `keccak256(abi.encodePacked(owner, c))` — 20 bytes then 32, never re-ordered.
 *
 * `encodePacked`, not `encode`: the contract concatenates the raw address and
 * the raw word with no padding between them, and an ABI-encoded preimage would
 * be 64 bytes and a different id.
 */
export function jobIdOf(owner: Address, c: Hex): Hex {
  return keccak256(`0x${owner.slice(2)}${c.slice(2)}` as Hex);
}

/**
 * The EIP-712 domain both registries declare: `VORQ` version `2`.
 *
 * `Cancel(bytes32 jobId,uint64 issuedAt)` lives in this same domain; see
 * {@link cancelTypedData}.
 */
/**
 * Each registry declares its **own** EIP-712 domain name.
 *
 * They used to share `"VORQ"` and differ only in `verifyingContract`, which left
 * one real failure invisible: a configuration whose two address slots resolve to
 * the same contract produces digests indistinguishable from legitimate ones, and
 * a wrong `verifyingContract` never errors — it recovers a stranger. Distinct
 * names make the separators differ whatever the addresses are, and let a wallet
 * show which contract is being authorised. The contracts publish these via
 * ERC-5267 `eip712Domain()`; `assertDomains` checks them against the live chain
 * at boot.
 */
export const EIP712_NAMES = {
  job: "VORQ Jobs",
  provider: "VORQ Providers",
  ask: "VORQ Asks",
} as const;

/** The domain version all three registries sign under. */
export const EIP712_VERSION = "2";

const vorqDomain = (chainId: number, verifyingContract: Address) =>
  ({ name: EIP712_NAMES.job, version: EIP712_VERSION, chainId, verifyingContract }) as const;

/**
 * `Cancel(bytes32 jobId,uint64 issuedAt)` — `JobRegistry.CANCEL_TYPEHASH`.
 *
 * Recovered here against the owner in the order's row: an open order exists
 * only in this node's database, so its cancel is decided here and relayed
 * nowhere (`match/held.ts`).
 */
export function cancelTypedData(chainId: number, jobRegistry: Address, jobId: Hex, issuedAt: bigint) {
  return {
    domain: vorqDomain(chainId, jobRegistry),
    types: {
      Cancel: [
        { name: "jobId", type: "bytes32" },
        { name: "issuedAt", type: "uint64" },
      ],
    },
    primaryType: "Cancel",
    message: { jobId, issuedAt },
  } as const;
}

/** A caller's consent to one sync call. `cap` is atomic; `expiry` is unix seconds. */
export interface SyncCall {
  owner: Address;
  provider: number;
  cap: bigint;
  expiry: bigint;
  nonce: Hex;
}

/**
 * `SyncCall(address owner,uint32 provider,uint128 cap,uint64 expiry,bytes32 nonce)` —
 * `JobRegistry.SYNC_TYPEHASH`, member for member. The hold door checks it, and
 * `proposeSync` checks the latest one per debited owner again.
 */
export function syncCallTypedData(chainId: number, jobRegistry: Address, call: SyncCall) {
  return {
    domain: vorqDomain(chainId, jobRegistry),
    types: {
      SyncCall: [
        { name: "owner", type: "address" },
        { name: "provider", type: "uint32" },
        { name: "cap", type: "uint128" },
        { name: "expiry", type: "uint64" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "SyncCall" as const,
    message: {
      owner: call.owner,
      provider: call.provider,
      cap: call.cap,
      expiry: call.expiry,
      nonce: call.nonce,
    },
  };
}

/** A wallet's grant to a session key: calls the key signs for `owner` with this `expiry`. */
export interface SyncKey {
  owner: Address;
  key: Address;
  expiry: bigint;
}

/**
 * `SyncKey(address owner,address key,uint64 expiry)` — `JobRegistry.SYNC_KEY_TYPEHASH`.
 * A session's `SyncCall` is signed by `key` and carries this `expiry`.
 */
export function syncKeyTypedData(chainId: number, jobRegistry: Address, grant: SyncKey) {
  return {
    domain: vorqDomain(chainId, jobRegistry),
    types: {
      SyncKey: [
        { name: "owner", type: "address" },
        { name: "key", type: "address" },
        { name: "expiry", type: "uint64" },
      ],
    },
    primaryType: "SyncKey" as const,
    message: { owner: grant.owner, key: grant.key, expiry: grant.expiry },
  };
}

/**
 * `Order(address owner,bytes32 c,uint32 modelId,uint32 slaSecs,uint128 rateIn,`
 * `uint128 rateOut,uint32 unitsIn,uint32 unitsOut,uint32 designated,uint64 expiresAt)`
 *
 * `JobRegistry.ORDER_TYPEHASH`, member for member. `owner` is signed because a
 * contract wallet's signature is its signer key's: without it, one key behind two
 * wallets would sign an order both could be charged for. **`taskCid` is not a
 * member**. The client cannot know the name when it signs: it hands the container
 * bytes to this node with the order, the node pins them, and the storage service
 * mints the CID inside the same call. So the CID is a member of the `Order`
 * struct `claim` takes (still in `Posted`, still `EmptyTaskCid` on empty) and not
 * a signed one.
 *
 * **Regenerating the ABI carries none of this**: the struct still has the
 * member. The type string below is the whole difference, and a signature made
 * over one that included it recovers a different address and is refused.
 * `test/api-post.test.ts` proves both directions.
 *
 * Nothing is lost by dropping it: the signed `c` welds the container to
 * `jobId = keccak256(owner ‖ c)`, every claimant re-derives it from the bytes it
 * fetched, and a locator naming anything else names bytes no claimant accepts.
 */
export function orderTypedData(chainId: number, jobRegistry: Address, owner: Address, terms: Terms) {
  return {
    domain: vorqDomain(chainId, jobRegistry),
    types: {
      Order: [
        { name: "owner", type: "address" },
        { name: "c", type: "bytes32" },
        { name: "modelId", type: "uint32" },
        { name: "slaSecs", type: "uint32" },
        { name: "rateIn", type: "uint128" },
        { name: "rateOut", type: "uint128" },
        { name: "unitsIn", type: "uint32" },
        { name: "unitsOut", type: "uint32" },
        { name: "designated", type: "uint32" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    primaryType: "Order" as const,
    message: {
      owner,
      c: terms.c,
      modelId: terms.modelId,
      slaSecs: terms.slaSecs,
      rateIn: terms.rateIn,
      rateOut: terms.rateOut,
      unitsIn: terms.unitsIn,
      unitsOut: terms.unitsOut,
      designated: terms.designated,
      expiresAt: terms.expiresAt,
    },
  };
}

/**
 * The CID's UTF-8 bytes — what `order.taskCid` is on chain.
 *
 * `taskCid` is in the struct and not in the typehash, so this is what encodes
 * the name this node's own pin minted into the `Order` that `claim` takes.
 */
export const taskCidHex = (taskCid: string): Hex =>
  `0x${Buffer.from(taskCid, "utf8").toString("hex")}`;

/**
 * `Terms(address owner,uint128 rateIn,uint128 rateOut,uint32 unitsIn,uint32 unitsOut,
 * uint32 slaSecs,uint64 gasFee,address relayer)` — what `submitAndSettle`, `fail`
 * and `reclaim` pass back to the contract, which requires it to hash to the job's
 * stored `termsHash`. Built from the job's row: the order's members, the `gasFee`
 * its `Posted` announced, and the `relayer` its `Claimed` announced — whichever
 * coordinator landed the claim, not necessarily this one.
 */
export interface ExitTerms {
  owner: Address;
  rateIn: bigint;
  rateOut: bigint;
  unitsIn: number;
  unitsOut: number;
  slaSecs: number;
  gasFee: bigint;
  relayer: Address;
}

/** The `jobs` columns {@link exitTermsOf} reads. */
export const EXIT_TERMS_COLUMNS =
  "owner, rate_in, rate_out, units_in, units_out, sla_secs, gas_fee, relayer";

export interface ExitTermsRow {
  owner: Buffer;
  rate_in: bigint;
  rate_out: bigint;
  units_in: bigint;
  units_out: bigint;
  sla_secs: bigint;
  gas_fee: bigint;
  /** NULL until the job's `Claimed` is indexed. */
  relayer: Buffer | null;
}

/**
 * One job row's {@link ExitTerms}. Throws on a row whose claim is not indexed:
 * the relayer is hashed into the stored terms, so there is no value to stand in
 * for it — callers select only rows with one.
 */
export function exitTermsOf(row: ExitTermsRow): ExitTerms {
  if (row.relayer === null) throw new Error("exit terms built from a job row whose Claimed is not indexed");
  return {
    owner: getAddress(`0x${row.owner.toString("hex")}`) as Address,
    rateIn: BigInt(row.rate_in),
    rateOut: BigInt(row.rate_out),
    unitsIn: Number(row.units_in),
    unitsOut: Number(row.units_out),
    slaSecs: Number(row.sla_secs),
    gasFee: BigInt(row.gas_fee),
    relayer: getAddress(`0x${row.relayer.toString("hex")}`) as Address,
  };
}

/** What a claim locks out of the owner's balance: `cap + feeCap + gasFee`, `JobRegistry._locked`. */
export function lockOf(
  terms: Pick<Terms, "rateIn" | "rateOut" | "unitsIn" | "unitsOut">,
  feeBps: number,
  gasFee: bigint,
): bigint {
  const cap = capOf(terms);
  return cap + feeOf(cap, feeBps) + gasFee;
}

/** `DOMAIN_SEPARATOR()` — the one member of the payment token and of the three
 * registries this check calls. Not a vendored ABI (R32). */
const domainSeparatorAbi = [
  {
    type: "function",
    name: "DOMAIN_SEPARATOR",
    inputs: [],
    outputs: [{ type: "bytes32" }],
    stateMutability: "view",
  },
] as const;

/**
 * The four-member domain of one contract, as this node computes it.
 *
 * The name and the version are the contract's own — the registries no longer
 * share one, and the payment token declares its own pair. `chainId` is widened to
 * `bigint` for the hash only: `EIP712Domain.chainId` is a `uint256` and viem
 * types the value it hashes accordingly. Built from configuration every time,
 * never a quoted separator (R6).
 */
const domainHash = (
  name: string,
  version: string,
  chainId: number,
  verifyingContract: Address,
): Hex =>
  hashDomain({
    domain: { name, version, chainId: BigInt(chainId), verifyingContract },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });

/**
 * Asserts that every contract this node verifies signatures against hashes the
 * domain this node signs and recovers with.
 *
 * This is the only check in the system that is not a fixture. `signing-v3.json`
 * proves the four codebases agree with each other; nothing in it can prove they
 * agree with *the chain this process just booted on*, because `verifyingContract`
 * is deployment data supplied at runtime. A wrong address in configuration does
 * not error — it recovers a stranger, and every op is refused for a reason
 * nothing reports. Reading each deployed separator and comparing it with the
 * locally computed one turns that into a refusal to start.
 *
 * Distinct domain names make this check strictly sharper than it used to be: two
 * address slots resolving to the same contract now produce two different expected
 * separators, so the collision is caught rather than silently agreeing.
 */
export async function assertDomains(client: PublicClient, addresses: Addresses): Promise<void> {
  // The payment token is one row of the same table: its domain is deployment
  // data like any other, every deposit authorization is signed under it, and a
  // mismatch is invisible until a relayed deposit reverts inside the token.
  const contracts = [
    ["job registry", EIP712_NAMES.job, "2", addresses.jobRegistry],
    ["provider registry", EIP712_NAMES.provider, "2", addresses.providerRegistry],
    ["ask registry", EIP712_NAMES.ask, "2", addresses.askRegistry],
    ["payment token", addresses.tokenDomain.name, addresses.tokenDomain.version, addresses.usdc],
  ] as const;

  for (const [label, name, version, address] of contracts) {
    const expected = domainHash(name, version, addresses.chainId, address);

    // R77-off-request-path: a boot-time deployment check, run before anything is
    // listening. There is no caller whose request could be misclassified.
    const deployed = (await client.readContract({
      address,
      abi: domainSeparatorAbi,
      functionName: "DOMAIN_SEPARATOR",
    })) as Hex;

    if (deployed.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `the ${label} at ${address} reports domain separator ${deployed}, but chain ` +
          `${addresses.chainId} with domain "${name}" version ${version} computes ${expected}. Every ` +
          `signature this node verified against it would recover a stranger, and every op would ` +
          `be refused with nothing naming the cause. Check that the configured address is the ` +
          `contract you think it is.`,
      );
    }
  }
}

/**
 * The {@link ExitTerms} of one job, from its row, or `null` when this node has no
 * row for it or has not yet indexed its `Claimed` — the same answer: this node
 * does not know the job as claimed.
 */
export async function readExitTerms(db: Queryable, jobId: Hex): Promise<ExitTerms | null> {
  const { rows } = await db.query<ExitTermsRow>(
    `SELECT ${EXIT_TERMS_COLUMNS} FROM jobs WHERE job_id = $1 AND relayer IS NOT NULL`,
    [Buffer.from(jobId.slice(2), "hex")],
  );
  const row = rows[0];
  return row === undefined ? null : exitTermsOf(row);
}
