import { Type } from "typebox";
import { encodeFunctionData, getAddress, type Abi, type Hex } from "viem";
import { jobRegistryAbi } from "../../abi/jobRegistry.js";
import { atFloor, chainParams, type Chain, type ChainParams } from "../../chain/client.js";
import { hasCodeAtFloor, walletNotDeployed } from "../../chain/owner-sig.js";
import { decodeRevert, isVerdict } from "../../chain/revert.js";
import type { Address } from "../../config.js";
import { formatUsd } from "../../money.js";
import { sendFailure, viewRead } from "../chain-failure.js";
import {
  addressOf,
  chainGate,
  requireChain,
  signerOf,
  signInGate,
  type App,
  type RouteDeps,
} from "../deps.js";
import { ApiError } from "../errors.js";
import { exitAtOf, fundsOf, underOwnerFunds } from "../funding.js";
import { moneyLimiter } from "../rate-limit.js";
import {
  Address as AddressIn,
  SIGN_IN,
  errors,
  Hex32,
  HexOut,
  Int,
  Nullable,
  OwnerSig,
  SafeUint,
  Usd,
  UsdOut,
} from "../schemas/common.js";
import { usdParam } from "../usd.js";

/**
 * The prepaid balance: `GET /v1/balance` and `POST /v1/deposits`.
 *
 * A client pays for jobs from a balance `JobRegistry` holds for it. A claim
 * locks the job's `cap + feeCap + gasFee` out of it; settlement returns what
 * the job did not use. A deposit is **gasless for the client**: an EIP-3009
 * `ReceiveWithAuthorization` from the owner to the registry, under the payment
 * token's own domain, `validAfter = 0`, a random nonce, which this node's
 * relayer sends; `JobRegistry.deposit` pulls it and credits `value − depositFee`.
 * The owner may be a contract wallet: the token checks its signature through
 * ERC-1271, and the simulate is what checks it here.
 *
 * Withdrawing is a full-balance exit no door here takes part in: the owner sends
 * `JobRegistry.requestWithdraw()` from its own wallet, which sets `exit_at` 24 h
 * out and makes `claim` refuse it, and once `exit_at` has passed anyone may send
 * `withdraw(owner)` — this node's withdraw keeper does (`keepers/withdrawals.ts`).
 *
 * **Authority is the signature; the sign-in is a transport gate only**, as on
 * every other door. The owner is in the body because the chain needs it, and a
 * sign-in of one wallet relaying another's signed deposit is as harmless as a
 * stranger relaying it: the contract only ever moves the signer's own funds.
 *
 * The deposit simulates the exact transaction from the relayer before any gas
 * is spent, and runs under the owner's funds queue (`underOwnerFunds`), so no
 * concurrent post or batch hold of the same owner decides against a balance it
 * is about to change.
 *
 * ```
 * 200 {owner, balance, reserved, available, deposit_fee, exit_at}   both
 * 400 invalid_request_error             malformed                   not retryable
 * 401 invalid_sign_in                   no valid sign-in            not retryable
 * 409 {error:{code:"<ContractError>"}}  THE CHAIN REFUSED IT        not retryable
 * 409 wallet_not_deployed               no code, non-65-byte sig    not retryable
 * 429 busy / rate_limit_exceeded        see `api/queue.ts`, `rate-limit.ts`
 * 503 relay_unavailable / chain_unreachable                             RETRYABLE
 * 504 receipt_timeout                   broadcast, no receipt in time not retryable
 * ```
 *
 * `balance` is `JobRegistry.balanceOf` at the node's floor — already net of every
 * claimed job's lock — `reserved` is what this owner's open orders will lock when
 * they are claimed, and `available` is the difference: what a new order can draw
 * on.
 */

/** How long the node waits for a relayed deposit's receipt. */
const RECEIPT_TIMEOUT_MS = 60_000;

const ABIS: readonly Abi[] = [jobRegistryAbi as Abi];

/**
 * EIP-3009's `authorizationState(authorizer, nonce)` — whether a deposit
 * authorization has been used. Not a vendored ABI: the payment token is not one
 * of the three contracts this node vendors, and this is the one member of it
 * besides `DOMAIN_SEPARATOR` it reads.
 */
export const authorizationStateAbi = [
  {
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

const BalanceBody = Type.Object({
  owner: HexOut("The owner, checksummed."),
  balance: UsdOut("JobRegistry.balanceOf: the prepaid balance, net of every claimed job's lock."),
  reserved: UsdOut("What this owner's open orders will lock when they are claimed."),
  available: UsdOut("balance − reserved, floored at 0: what a new order can draw on."),
  deposit_fee: UsdOut("The flat fee the registry takes from each deposit."),
  exit_at: Nullable(
    Int(
      "JobRegistry.exitAt, unix seconds: when a requested withdrawal pays the whole balance out. " +
        "null when none is pending; while one is, no new order can lock this balance.",
    ),
  ),
});

export function balanceRoutes(app: App, deps: RouteDeps): void {
  const limiter = moneyLimiter(deps.config.moneyRateLimit);
  const gate = [chainGate(deps.chain), signInGate(deps)];

  // Built on first use, as in `post.ts`: the app is constructible without a
  // chain, and the cache must outlive the request.
  let params: ChainParams | null = null;
  const configOf = (chain: Chain): ChainParams =>
    (params ??= chainParams(chain, deps.config.addresses));

  /** The balance body for `owner`, read at the node's floor. */
  async function balanceBody(chain: Chain, owner: Address) {
    const config = configOf(chain);
    const [feeBps, depositFee] = await Promise.all([
      viewRead("config_read", () => config.feeBps()),
      viewRead("config_read", () => config.depositFee()),
    ]);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const { jobRegistry } = deps.config.addresses;
    const [funds, exitAt] = await Promise.all([
      fundsOf(chain, deps.db, jobRegistry, owner, feeBps, now),
      exitAtOf(chain, jobRegistry, owner),
    ]);
    const { decimals } = deps.config.addresses;
    return {
      owner,
      balance: formatUsd(funds.balance, decimals),
      reserved: formatUsd(funds.reserved, decimals),
      available: formatUsd(funds.available, decimals),
      deposit_fee: formatUsd(depositFee, decimals),
      exit_at: exitAt === 0n ? null : Number(exitAt),
    };
  }

  app.get(
    "/v1/balance",
    {
      onRequest: gate,
      schema: {
        tags: ["balance"],
        summary: "Read the signed-in wallet's prepaid balance",
        security: SIGN_IN,
        response: { 200: BalanceBody, ...errors(401, 503) },
      },
    },
    async (request) => {
    const chain = requireChain(deps.chain);
    return balanceBody(chain, addressOf(signerOf(request)));
    },
  );

  app.post(
    "/v1/deposits",
    {
      onRequest: gate,
      schema: {
        tags: ["balance"],
        summary: "Deposit into a prepaid balance",
        description:
          "Relays one EIP-3009 `ReceiveWithAuthorization` from `owner` to the JobRegistry " +
          "(`validAfter` 0). The registry credits `value − deposit_fee`. An authorization already " +
          "used answers the current balance.",
        security: SIGN_IN,
        body: Type.Object({
          owner: AddressIn({ description: "The depositor, who signs the authorization." }),
          value: Usd({ description: "What the authorization moves, in USD, deposit fee included." }),
          valid_before: SafeUint({ description: "The authorization's deadline, unix seconds." }),
          nonce: Hex32({ description: "The authorization's random nonce." }),
          auth_sig: OwnerSig({
            description:
              "EIP-3009 `ReceiveWithAuthorization` under the token's domain: 65 bytes from a key, or the " +
              "owner's ERC-1271 signature.",
          }),
        }),
        response: { 200: BalanceBody, ...errors(400, 401, 409, 429, 503, 504) },
      },
    },
    async (request, reply) => {
    const chain = requireChain(deps.chain);
    const { addresses } = deps.config;
    const owner = getAddress(request.body.owner) as Address;
    const value = usdParam(request.body.value, addresses.decimals, "value");
    const validBefore = BigInt(request.body.valid_before);
    const nonce = request.body.nonce.toLowerCase() as Hex;

    const authSig = request.body.auth_sig as Hex;
    await requireDeployedFor(chain, owner, authSig);

    const used = () =>
      viewRead("authorization_state_read", () =>
        atFloor(chain, (pin) =>
          chain.publicClient.readContract({
            address: addresses.usdc,
            abi: authorizationStateAbi,
            functionName: "authorizationState",
            args: [owner, nonce],
            ...pin,
          }),
        ),
      );

    const data = encodeFunctionData({
      abi: jobRegistryAbi,
      functionName: "deposit",
      args: [owner, value, validBefore, nonce, authSig],
    });

    return underOwnerFunds(owner, async () => {
      // An authorization is single-use on the token. One already spent — a
      // retried request whose first attempt landed — is answered with the
      // balance it produced, and nothing is relayed.
      if (await used()) return reply.code(200).send(await balanceBody(chain, owner));
      const release = limiter.take(owner, 0n);
      try {
        await simulateThenRelay(chain, addresses.jobRegistry, data);
      } catch (error) {
        release();
        // The same authorization landed between the read above and here.
        if (error instanceof ApiError && error.status === 409 && (await used())) {
          return reply.code(200).send(await balanceBody(chain, owner));
        }
        throw error;
      }
      return reply.code(200).send(await balanceBody(chain, owner));
    });
    },
  );
}

/**
 * `409 wallet_not_deployed` for a signature longer or shorter than a key's from an
 * owner with no code: a contract wallet not yet deployed, which the token cannot
 * check. A 65-byte signature needs no read — the simulate decides it.
 */
async function requireDeployedFor(chain: Chain, owner: Address, signature: Hex): Promise<void> {
  if (signature.length !== 2 + 2 * 65 && !(await hasCodeAtFloor(chain, owner))) throw walletNotDeployed(owner);
}

/** `409`, refused, with the reason as `code`. Not retryable (R57). */
function refusal(code: string, message: string, param: string | null): ApiError {
  return new ApiError(409, "invalid_request", message, param, code);
}

/**
 * `eth_call` the exact transaction from the relayer, then send it, then wait for
 * its receipt.
 *
 * At the node's floor, like every op the relayer sends: `latest` on a
 * load-balanced endpoint can be a node that has not seen what this node just
 * relayed.
 *
 * A refusal is a verdict only if the endpoint actually returned one (R72): an
 * unreachable endpoint, a rate limit or an empty relayer wallet is the node's
 * failure and answers `503`, retryably, through `sendFailure`.
 */
async function simulateThenRelay(chain: Chain, to: Address, data: Hex): Promise<void> {
  const classify = (error: unknown): ApiError => {
    if (!isVerdict(error)) return sendFailure(error);
    const revert = decodeRevert(error, ABIS);
    const detail = revert.reason === "unknown" && revert.raw !== null ? ` (${revert.raw})` : "";
    return refusal(revert.reason, `the chain refused this transaction: ${revert.reason}${detail}`, null);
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
    status = (await chain.receipt(txHash, RECEIPT_TIMEOUT_MS)).status;
  } catch {
    throw new ApiError(
      504,
      "receipt_timeout",
      `transaction ${txHash} was relayed but no receipt arrived within ${RECEIPT_TIMEOUT_MS} ms; ` +
        "read GET /v1/balance rather than sending it again",
      null,
      txHash,
    );
  }
  if (status !== "success") {
    throw refusal("reverted", `transaction ${txHash} was mined and reverted`, null);
  }
}
