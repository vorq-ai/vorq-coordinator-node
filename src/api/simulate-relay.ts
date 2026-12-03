import type { Abi, Hex } from "viem";
import { jobRegistryAbi } from "../abi/jobRegistry.js";
import { atFloor, type Chain } from "../chain/client.js";
import { decodeRevert, isVerdict } from "../chain/revert.js";
import type { Address } from "../config.js";
import { sendFailure } from "./chain-failure.js";
import { ApiError } from "./errors.js";

/** How long a relayed transaction's receipt is waited for, unless the door says less. */
export const RELAY_RECEIPT_TIMEOUT_MS = 60_000;

const ABIS: readonly Abi[] = [jobRegistryAbi as Abi];

/** `409`, refused, with the reason as `code`. Not retryable (R57). */
function refusal(code: string, message: string): ApiError {
  return new ApiError(409, "invalid_request", message, null, code);
}

/**
 * `eth_call` the exact transaction from the relayer, then send it, then wait for
 * its receipt. The relayer-funded doors' one path: the deposit and the x402
 * sweep.
 *
 * At the node's floor, like every op the relayer sends: `latest` on a
 * load-balanced endpoint can be a node that has not seen what this node just
 * relayed.
 *
 * A refusal is a verdict only if the endpoint actually returned one (R72): a
 * `409` whose `code` is the contract's error name, or `reverted` for one mined
 * and reverted. An unreachable endpoint, a rate limit or an empty relayer wallet
 * is the node's failure and answers `503`, retryably, through `sendFailure`.
 * No receipt within `receiptTimeoutMs` is a `504`: the transaction is on the
 * wire, so the state it changes is what to read next, not a resend.
 */
export async function simulateThenRelay(
  chain: Chain,
  to: Address,
  data: Hex,
  receiptTimeoutMs = RELAY_RECEIPT_TIMEOUT_MS,
): Promise<void> {
  const classify = (error: unknown): ApiError => {
    if (!isVerdict(error)) return sendFailure(error);
    const revert = decodeRevert(error, ABIS);
    const detail = revert.reason === "unknown" && revert.raw !== null ? ` (${revert.raw})` : "";
    // A token's `require` text is the diagnosis ("transfer amount exceeds balance");
    // the name it travels under, `Error`, says nothing.
    return refusal(revert.reason, `the chain refused this transaction: ${revert.message ?? revert.reason}${detail}`);
  };

  let gas: bigint;
  try {
    await atFloor(chain, (pin) => chain.publicClient.call({ account: chain.account.address, to, data, ...pin }));
    gas = await atFloor(chain, (pin) =>
      chain.publicClient.estimateGas({ account: chain.account, to, data, ...pin }),
    );
  } catch (error) {
    throw classify(error);
  }

  let txHash: Hex;
  try {
    txHash = await chain.relay({ to, data, gas });
  } catch (error) {
    throw classify(error);
  }

  let status: "success" | "reverted";
  try {
    status = (await chain.receipt(txHash, receiptTimeoutMs)).status;
  } catch {
    throw new ApiError(
      504,
      "receipt_timeout",
      `transaction ${txHash} was relayed but no receipt arrived within ${receiptTimeoutMs} ms; ` +
        "read the state it changes rather than sending it again",
      null,
      txHash,
    );
  }
  if (status !== "success") {
    throw refusal("reverted", `transaction ${txHash} was mined and reverted`);
  }
}
