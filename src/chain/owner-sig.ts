import {
  encodeDeployData,
  encodeFunctionData,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  hashTypedData,
  hexToBytes,
  isErc6492Signature,
  parseErc6492Signature,
  recoverAddress,
  type Hex,
  type TypedDataDefinition,
} from "viem";
import { viewRead } from "../api/chain-failure.js";
import { ApiError } from "../api/errors.js";
import type { Address } from "../config.js";
import { atFloor, floorMemo, type Chain } from "./client.js";
import { causeChain, isVerdict } from "./revert.js";

/**
 * A client's signature, checked the way `SigCheck.isValid` checks it on chain,
 * so a door never admits what `claim` or `cancel` would refuse.
 *
 *   * no code at `owner` → exactly 65 bytes, `v` 27 or 28, and `ecrecover`
 *     yields `owner`;
 *   * code at `owner` → `isValidSignature(digest, sig)` succeeds within
 *     {@link ERC1271_GAS}, returns at least one word, and that word is
 *     {@link ERC1271_MAGIC} — an EIP-7702 delegation is code, as on chain.
 *
 * Both reads are pinned at the node's floor, like every authorising read.
 */

/** `SigCheck.ERC1271_GAS`: the gas the owner's `isValidSignature` gets on chain. */
export const ERC1271_GAS = 40_000n;

/**
 * What a relayed `claim` adds to its gas estimate, so the owner's
 * `isValidSignature` always gets its whole stipend.
 *
 * An estimate is the least gas at which the transaction succeeds at the
 * estimate's state, so the wallet gets only what it used then: EIP-150 forwards
 * at most 63/64 of what is left, and nothing more is left. A wallet that needs
 * more at inclusion than at the floor fails its `staticcall`, and `claim` reverts
 * `InvalidOrderSignature` on the relayer's gas. `ceil(ERC1271_GAS · 64/63)` more
 * makes the forward the full stipend whatever the estimate left. Unused gas is
 * not charged, so the margin costs nothing on a key owner's op.
 */
export const ERC1271_GAS_MARGIN = (ERC1271_GAS * 64n + 62n) / 63n;

/** `SigCheck.ERC1271_MAGIC`, `isValidSignature`'s selector. */
export const ERC1271_MAGIC = "0x1626ba7e" as const;

/** The one word that accepts: the magic, left-aligned — `bytes32(ERC1271_MAGIC)`. */
const MAGIC_WORD = `${ERC1271_MAGIC}${"0".repeat(56)}`;

export const erc1271Abi = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ type: "bytes4" }],
  },
] as const;

/**
 * One `eth_getCode` per owner per floor block, per chain: a batch of one
 * owner's lines asks once, not once per line. Exact, not a TTL: the code at a
 * fixed block never changes.
 */
const codeReads = new WeakMap<Chain, ReturnType<typeof floorMemo>>();

/** Whether `address` carries code at the node's floor. A failed read is a retryable `503`. */
export async function hasCodeAtFloor(chain: Chain, address: Address): Promise<boolean> {
  let memo = codeReads.get(chain);
  if (memo === undefined) codeReads.set(chain, (memo = floorMemo()));
  const code = await viewRead("owner_code_read", () =>
    memo(chain, address.toLowerCase(), (at) => chain.publicClient.getCode({ address, ...at })),
  );
  // viem answers no code as `undefined`; some endpoints answer `0x`.
  return code !== undefined && code !== "0x";
}

/**
 * The gas limit that leaves the wallet exactly {@link ERC1271_GAS} to execute.
 *
 * An `eth_call`'s limit pays the intrinsic cost before any code runs —
 * 21 000 plus 4 per zero and 16 per non-zero calldata byte — so the wallet gets
 * `limit − intrinsic`, the same 40 000 the contract's `staticcall` hands it.
 * EIP-7623's calldata floor (10 per token, a non-zero byte four tokens) is only a
 * minimum the limit must reach; it takes nothing from execution.
 */
export function erc1271CallGas(data: Hex): bigint {
  const bytes = hexToBytes(data);
  const zeros = BigInt(bytes.filter((b) => b === 0).length);
  const nonZero = BigInt(bytes.length) - zeros;
  const intrinsic = 21_000n + 4n * zeros + 16n * nonZero;
  const floor = 21_000n + 10n * (zeros + 4n * nonZero);
  const limit = intrinsic + ERC1271_GAS;
  return limit > floor ? limit : floor;
}

/**
 * The EVM halts an endpoint reports without revert data. On chain each of them
 * is the `staticcall` returning `false`, so each is a refusal here, not an outage.
 */
const HALT = /out ?of ?gas|invalid opcode|stack (?:under|over)flow|invalid jump/i;

const halted = (error: unknown): boolean => {
  const chain = causeChain(error);
  return (
    chain.some((node) => typeof node.code === "number") &&
    chain.some((node) => HALT.test(`${String(node.message ?? "")} ${String(node.details ?? "")}`))
  );
};

/**
 * Whether the wallet at `account` accepts `signature` over `hash` through
 * ERC-1271, as `SigCheck` decides it.
 *
 * `caller` is who the contract's `staticcall` comes from — the JobRegistry for
 * an order or a cancel — so a wallet that reads its caller (an
 * ERC-7739 wallet reads the caller's EIP-712 domain) answers what it answers on
 * chain. A revert or an EVM halt is `false`; an endpoint that does not answer is
 * a retryable `503`.
 */
export async function erc1271Valid(
  chain: Chain,
  account: Address,
  hash: Hex,
  signature: Hex,
  caller: Address | undefined,
): Promise<boolean> {
  const data = encodeFunctionData({ abi: erc1271Abi, functionName: "isValidSignature", args: [hash, signature] });
  const returned = await judgedCall(chain, "owner_signature_read", {
    account: caller,
    to: account,
    data,
    gas: erc1271CallGas(data),
  });
  return returned !== null && returned.length >= MAGIC_WORD.length && returned.slice(0, MAGIC_WORD.length).toLowerCase() === MAGIC_WORD;
}

/**
 * The gas the deployless ERC-6492 validator gets: the wallet's factory call that
 * deploys it inside the `eth_call`, then its `isValidSignature`. A wallet that
 * needs more is refused, as an EVM halt.
 */
export const ERC6492_GAS = 2_000_000n;

/**
 * Whether the undeployed wallet at `account` accepts the ERC-6492 `signature`
 * over `hash`, through the deployless universal validator: an `eth_call` with no
 * `to` whose init code deploys the wallet through the factory the signature
 * names and answers one byte, `0x01` for valid.
 *
 * Issued here rather than through viem's `verifyHash`, which answers `false` for
 * any failed call — an unreachable endpoint included. A revert or an EVM halt is
 * `false`; an endpoint that does not answer is a retryable `503 sign_in_read`.
 */
export async function erc6492Valid(chain: Chain, account: Address, hash: Hex, signature: Hex): Promise<boolean> {
  const data = encodeDeployData({
    abi: erc6492SignatureValidatorAbi,
    bytecode: erc6492SignatureValidatorByteCode,
    args: [account, hash, signature],
  });
  const returned = await judgedCall(chain, "sign_in_read", { data, gas: ERC6492_GAS });
  return returned !== null && returned !== "0x" && BigInt(returned) === 1n;
}

/**
 * Whether `signature` is `signer`'s over `digest` as an EIP-3009 payment token
 * takes it (`SignatureChecker`), and no stricter: a key's signature recovers to
 * `signer`; an address with code answers its `isValidSignature`, called from
 * the token with no gas bound, an ERC-6492 wrapper taken off first; an address
 * without code is a wallet not yet deployed, asked through the deployless
 * ERC-6492 validator. A revert or an EVM halt is `false`; a read that fails is
 * a retryable `503`.
 */
export async function tokenSigValid(
  chain: Chain,
  token: Address,
  signer: Address,
  digest: Hex,
  signature: Hex,
): Promise<boolean> {
  const recovered = await recoverAddress({ hash: digest, signature }).catch(() => null);
  if (recovered !== null && recovered.toLowerCase() === signer.toLowerCase()) return true;
  if (await hasCodeAtFloor(chain, signer)) {
    const inner = isErc6492Signature(signature) ? parseErc6492Signature(signature).signature : signature;
    const data = encodeFunctionData({ abi: erc1271Abi, functionName: "isValidSignature", args: [digest, inner] });
    const returned = await judgedCall(chain, "payment_signature_read", { account: token, to: signer, data });
    return returned !== null && returned.length >= MAGIC_WORD.length && returned.slice(0, MAGIC_WORD.length).toLowerCase() === MAGIC_WORD;
  }
  if (!isErc6492Signature(signature)) return false;
  const data = encodeDeployData({
    abi: erc6492SignatureValidatorAbi,
    bytecode: erc6492SignatureValidatorByteCode,
    args: [signer, digest, signature],
  });
  const returned = await judgedCall(chain, "payment_signature_read", { data });
  return returned !== null && returned !== "0x" && BigInt(returned) === 1n;
}

/**
 * One `eth_call` at the node's floor that decides a signature: its return data,
 * or `null` when the endpoint answered with a revert or an EVM halt — the chain's
 * refusal. Any other failure is the node's, a retryable `503` naming `code`.
 */
function judgedCall(
  chain: Chain,
  code: string,
  request: { account?: Address; to?: Address; data: Hex; gas?: bigint },
): Promise<Hex | null> {
  return viewRead(code, () =>
    atFloor(chain, async (at) => {
      try {
        return (await chain.publicClient.call({ ...request, ...at })).data ?? "0x";
      } catch (error) {
        if (isVerdict(error) || halted(error)) return null;
        throw error;
      }
    }),
  );
}

/**
 * The refusal for an owner with no code and a signature that is not 65 bytes:
 * a contract wallet not yet deployed (an ERC-6492 signature). It can sign in, but
 * the registry and the payment token both need code at the address.
 */
export function walletNotDeployed(owner: Address): ApiError {
  return new ApiError(
    409,
    "invalid_request",
    `owner ${owner} has no code, and only a deployed contract wallet signs with anything but a ` +
      "65-byte key signature: deploy the wallet, then sign again",
    "owner",
    "wallet_not_deployed",
  );
}

/**
 * `JobRegistry._recover(digest, sig)`: exactly 65 bytes, `v` 27 or 28 as the
 * precompile takes it, and no code read — what `proposeSync` checks a sync
 * proof with. `null` where the precompile answers the zero address.
 */
export async function recoverStrict(digest: Hex, signature: Hex): Promise<Address | null> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  const v = Number.parseInt(signature.slice(130, 132), 16);
  if (v !== 27 && v !== 28) return null;
  try {
    const signer = await recoverAddress({ hash: digest, signature });
    return BigInt(signer) === 0n ? null : (signer as Address);
  } catch {
    // r or s out of range: the precompile answers the zero address.
    return null;
  }
}

/** {@link recoverStrict} yields `owner`, a nonzero address: the hold door takes no signature a batch would revert on. */
export async function recoversTo(digest: Hex, signature: Hex, owner: Address): Promise<boolean> {
  if (BigInt(owner) === 0n) return false;
  const signer = await recoverStrict(digest, signature);
  return signer !== null && signer.toLowerCase() === owner.toLowerCase();
}

/** An owner-signed artifact: `Order` or `Cancel` under the JobRegistry's domain. */
export interface OwnerTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/**
 * Whether `signature` is `owner`'s over `typedData`, exactly as `SigCheck.isValid`
 * decides it. The caller of the wallet's `isValidSignature` is the domain's
 * `verifyingContract`, the contract that checks it on chain.
 *
 * Throws `409 wallet_not_deployed` for an owner with no code and a signature that
 * is not 65 bytes, and a retryable `503` when a read fails.
 */
export async function verifyOwnerSig(
  chain: Chain,
  owner: Address,
  typedData: OwnerTypedData,
  signature: Hex,
): Promise<boolean> {
  const digest = hashTypedData(typedData as unknown as TypedDataDefinition);
  if (await hasCodeAtFloor(chain, owner)) {
    return erc1271Valid(chain, owner, digest, signature, typedData.domain.verifyingContract);
  }
  if (signature.length !== 2 + 2 * 65) throw walletNotDeployed(owner);
  return recoversTo(digest, signature, owner);
}
