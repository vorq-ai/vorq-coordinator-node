import type { FastifyReply } from "fastify";
import { Type } from "typebox";
import { encodeFunctionData, erc20Abi, getAddress, hashTypedData, type Hex } from "viem";
import { jobRegistryAbi } from "../../abi/jobRegistry.js";
import { atFloor, chainParams, type Chain, type ChainParams } from "../../chain/client.js";
import { hasCodeAtFloor, tokenSigValid, walletNotDeployed } from "../../chain/owner-sig.js";
import type { Address } from "../../config.js";
import { formatUsd } from "../../money.js";
import { viewRead } from "../chain-failure.js";
import {
  addressOf,
  chainGate,
  requireChain,
  signerOf,
  signInGate,
  type App,
  type RouteDeps,
} from "../deps.js";
import { ApiError, errorBody } from "../errors.js";
import { exitAtOf, fundsOf, ledgerOf, underOwnerFunds } from "../funding.js";
import { moneyLimiter } from "../rate-limit.js";
import { simulateThenRelay } from "../simulate-relay.js";
import {
  assertPaymentFor,
  bazaarExtension,
  decodePayment,
  encodeHeader,
  FacilitatorUnavailable,
  httpFacilitator,
  PAYMENT_SIGNATURE_HEADER,
  PaymentRefusal,
  requirementsOf,
  VALID_BEFORE_MARGIN_SECONDS,
  type Payment,
  type Requirements,
  type SettleResponse,
} from "../../x402.js";
import {
  Address as AddressIn,
  ErrorEnvelope,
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
 * `POST /v1/deposits/x402/{owner}` is the third door: a top-up paid with an x402
 * payment to the owner's deposit address, swept into the balance by this node's
 * relayer. See `topupRoutes` below.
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

/**
 * The top-up door's answer: what the chain says, and nothing this node holds.
 * The door takes no sign-in, so it never tells what a wallet's orders and sync
 * calls reserve.
 */
const TopupBody = Type.Object({
  owner: BalanceBody.properties.owner,
  balance: BalanceBody.properties.balance,
  deposit_fee: BalanceBody.properties.deposit_fee,
  exit_at: BalanceBody.properties.exit_at,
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

  // The x402 top-up shares this module's money limit: a sweep is a deposit
  // relayed for the owner, and counts as one.
  topupRoutes(app, deps, limiter, (chain) =>
    viewRead("config_read", () => configOf(chain).depositFee()),
  );
}

/** `JobRegistry.depositAddress(owner)` at the node's floor: the CREATE2 address an x402 top-up pays. */
function depositAddressOf(chain: Chain, jobRegistry: Address, owner: Address): Promise<Address> {
  return viewRead("deposit_address_read", () =>
    atFloor(chain, (pin) =>
      chain.publicClient.readContract({
        address: jobRegistry,
        abi: jobRegistryAbi,
        functionName: "depositAddress",
        args: [owner],
        ...pin,
      }),
    ),
  ) as Promise<Address>;
}

/**
 * `POST /v1/deposits/x402/{owner}?amount=<USD>`: a top-up paid with an x402 v2
 * `exact` payment, open to anyone, because the money is the payer's and the
 * credit can only ever be the owner's.
 *
 * The payment is an EIP-3009 transfer of `amount` to `depositAddress(owner)`,
 * the per-wallet CREATE2 address the registry derives; `sweep(owner)`,
 * permissionless, credits whatever sits there to the owner on `deposit`'s terms.
 *
 * ```
 * no PAYMENT-SIGNATURE     402 + PAYMENT-REQUIRED (the offer, with the Bazaar extension)
 * a payment for the offer  verify → settle → sweep → 200 {owner, balance, deposit_fee, exit_at}
 *                          + PAYMENT-RESPONSE
 * 400 amount_below_minimum / payment_malformed / payment_mismatch    before any facilitator call
 * 402 payment_invalid      outside its validity window, not the payer's signature, or the payer
 *                          short of the amount — before any facilitator call — or the facilitator's
 *                          verify refused it; a fresh PAYMENT-REQUIRED
 * 402 payment_failed       the facilitator's settle refused it; PAYMENT-RESPONSE says why
 * 503 facilitator_unavailable   no verdict; after a settle the payment may have moved   RETRYABLE
 * 503 sweep_pending        the payment settled and the credit has not landed           RETRYABLE
 * ```
 *
 * **The retry completes the credit, and the chain is the only state it needs.**
 * The authorization's `(from, nonce)` is single-use on the token, so once it
 * reads used, the payment has moved, and the same request skips the
 * facilitator and sweeps. Less than `X402_MIN_TOPUP_USD` at the address, or a
 * sweep finding nothing above the deposit fee there (`BadDepositValue`), means
 * the credit already landed — this request's or anyone's — and answers the
 * balance with nothing relayed and no money-limit slot taken. A sweep can only
 * ever credit the owner, so a request that merely claims a spent authorization
 * gets nothing.
 *
 * The answer carries only chain state — `JobRegistry.balanceOf`, the deposit
 * fee and `exitAt` — since anyone may call this door for any wallet.
 */
function topupRoutes(
  app: App,
  deps: RouteDeps,
  limiter: ReturnType<typeof moneyLimiter>,
  depositFeeOf: (chain: Chain) => Promise<bigint>,
): void {
  const facilitator = httpFacilitator(deps.config.x402);
  const { addresses } = deps.config;

  /** The payment token's `balanceOf(holder)` at the node's floor. */
  const tokenBalanceOf = (chain: Chain, holder: Address) =>
    viewRead("token_balance_read", () =>
      atFloor(chain, (pin) =>
        chain.publicClient.readContract({
          address: addresses.usdc,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [holder],
          ...pin,
        }),
      ),
    );

  /** The door's `200` body, read at the node's floor. */
  async function topupBody(chain: Chain, owner: Address) {
    const [{ balance }, exitAt, depositFee] = await Promise.all([
      ledgerOf(chain, addresses.jobRegistry, owner),
      exitAtOf(chain, addresses.jobRegistry, owner),
      depositFeeOf(chain),
    ]);
    return {
      owner,
      balance: formatUsd(balance, addresses.decimals),
      deposit_fee: formatUsd(depositFee, addresses.decimals),
      exit_at: exitAt === 0n ? null : Number(exitAt),
    };
  }

  /**
   * Why the payment cannot settle, checked here so a payment no facilitator
   * would take never reaches one: outside `validAfter ≤ now` and
   * `now + VALID_BEFORE_MARGIN_SECONDS ≤ validBefore`, the payer holding less
   * than the amount, or not the payer's `TransferWithAuthorization` under the
   * token's domain (a key, an ERC-1271 wallet, or an ERC-6492 wallet not yet
   * deployed). Nothing stricter than the facilitator's own verify; `null` when
   * none applies. The balance is read before the signature, so a payer that
   * holds nothing never reaches a wallet's `eth_call`.
   */
  async function unpayable(chain: Chain, payment: Payment, requirements: Requirements): Promise<string | null> {
    const { authorization } = payment;
    let validAfter: bigint;
    let validBefore: bigint;
    try {
      validAfter = BigInt(authorization.validAfter);
      validBefore = BigInt(authorization.validBefore);
    } catch {
      return "validAfter and validBefore must be integers";
    }
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (now < validAfter) return "the authorization is not valid yet";
    if (validBefore < now + BigInt(VALID_BEFORE_MARGIN_SECONDS)) {
      return `the authorization expires in under ${VALID_BEFORE_MARGIN_SECONDS} seconds`;
    }
    if ((await tokenBalanceOf(chain, authorization.from)) < BigInt(requirements.amount)) {
      return "the payer holds less than the amount";
    }

    const digest = hashTypedData({
      domain: {
        name: requirements.extra.name,
        version: requirements.extra.version,
        chainId: addresses.chainId,
        verifyingContract: requirements.asset,
      },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: {
        from: authorization.from,
        to: authorization.to,
        value: BigInt(authorization.value),
        validAfter,
        validBefore,
        nonce: authorization.nonce,
      },
    });
    if (!(await tokenSigValid(chain, requirements.asset, authorization.from, digest, payment.signature))) {
      return "the signature is not the payer's for this authorization";
    }
    return null;
  }

  /** Whether the authorization `(from, nonce)` is spent on the payment token. */
  const spent = (chain: Chain, payment: Payment) =>
    viewRead("authorization_state_read", () =>
      atFloor(chain, (pin) =>
        chain.publicClient.readContract({
          address: addresses.usdc,
          abi: authorizationStateAbi,
          functionName: "authorizationState",
          args: [payment.authorization.from, payment.authorization.nonce],
          ...pin,
        }),
      ),
    );

  /** The `402` offer: the envelope in the body, the `PaymentRequired` in its header. */
  async function offer(
    reply: FastifyReply,
    chain: Chain,
    owner: Address,
    amountUsd: string,
    requirements: Requirements,
    error: ApiError,
  ) {
    const fee = await depositFeeOf(chain);
    const credited = formatUsd(BigInt(requirements.amount) - fee, addresses.decimals);
    const example = {
      owner,
      balance: credited,
      deposit_fee: formatUsd(fee, addresses.decimals),
      exit_at: null,
    };
    const paymentRequired = {
      x402Version: 2,
      error: error.message,
      resource: {
        url: `${deps.config.publicUrl}/v1/deposits/x402/${owner}?amount=${amountUsd}`,
        description: "Top up a wallet's prepaid VORQ balance with USDC.",
        mimeType: "application/json",
      },
      accepts: [requirements],
      extensions: { bazaar: bazaarExtension(owner, amountUsd, example) },
    };
    return reply
      .code(402)
      .header("payment-required", encodeHeader(paymentRequired))
      .header("cache-control", "no-store")
      .header("x-vorq-retryable", "false")
      .send(errorBody(error));
  }

  /** `503 sweep_pending`: the money moved and the credit has not; the same request completes it. */
  const sweepPending = (settled: SettleResponse | null, cause: unknown): ApiError =>
    new ApiError(
      503,
      "relay_unavailable",
      `the payment settled${settled?.transaction ? ` (${settled.transaction})` : ""} and the credit has not ` +
        `landed (${(cause instanceof Error ? cause.message : String(cause)).split("\n")[0]}). Send the same request again to ` +
        "complete it: it settles nothing a second time.",
      null,
      "sweep_pending",
    );

  /**
   * `sweep(owner)`, simulated, relayed and confirmed, under the owner's funds
   * queue and its money limit. Less than `X402_MIN_TOPUP_USD` at the deposit
   * address, or `BadDepositValue`, is nothing left to sweep: the credit already
   * landed, so nothing is relayed. Below the minimum no slot is taken either, so
   * dust sent to the address cannot spend the owner's money limit.
   */
  async function credit(chain: Chain, owner: Address, depositAddress: Address): Promise<void> {
    const data = encodeFunctionData({ abi: jobRegistryAbi, functionName: "sweep", args: [owner] });
    await underOwnerFunds(owner, async () => {
      if ((await tokenBalanceOf(chain, depositAddress)) < deps.config.x402.minTopup) return;
      const release = limiter.take(owner, 0n);
      try {
        await simulateThenRelay(chain, addresses.jobRegistry, data);
      } catch (error) {
        release();
        if (error instanceof ApiError && error.code === "BadDepositValue") return;
        throw error;
      }
    });
  }

  app.post(
    "/v1/deposits/x402/:owner",
    {
      onRequest: chainGate(deps.chain),
      schema: {
        tags: ["balance"],
        summary: "Top up a prepaid balance with an x402 payment",
        description:
          "No sign-in. Without `PAYMENT-SIGNATURE`: `402` with the x402 v2 offer in `PAYMENT-REQUIRED` " +
          "(`exact`, the payment token, `payTo` = the owner's deposit address). With it: the facilitator " +
          "verifies and settles the payment, this node relays `sweep(owner)`, and the answer is the " +
          "on-chain balance, with `PAYMENT-RESPONSE`. A `503 sweep_pending` is completed by sending the " +
          "same request again.",
        params: Type.Object({ owner: AddressIn({ description: "The wallet to credit." }) }),
        querystring: Type.Object({
          amount: Usd({ description: "What the payment moves, in USD, deposit fee included." }),
        }),
        response: { 200: TopupBody, 402: ErrorEnvelope, ...errors(400, 429, 503) },
      },
    },
    async (request, reply) => {
      const chain = requireChain(deps.chain);
      const owner = getAddress(request.params.owner) as Address;
      const amount = usdParam(request.query.amount, addresses.decimals, "amount");
      const { minTopup } = deps.config.x402;
      if (amount < minTopup) {
        throw new ApiError(
          400,
          "invalid_request",
          `amount must be at least ${formatUsd(minTopup, addresses.decimals)}`,
          "amount",
          "amount_below_minimum",
        );
      }
      const amountUsd = formatUsd(amount, addresses.decimals);
      const requirements = requirementsOf(
        addresses,
        await depositAddressOf(chain, addresses.jobRegistry, owner),
        amount,
      );

      const header = request.headers[PAYMENT_SIGNATURE_HEADER];
      if (header === undefined) {
        return offer(
          reply,
          chain,
          owner,
          amountUsd,
          requirements,
          new ApiError(402, "invalid_request", "PAYMENT-SIGNATURE header is required", null, "payment_required"),
        );
      }

      let payment: Payment;
      try {
        payment = decodePayment(header);
        assertPaymentFor(payment, requirements);
      } catch (error) {
        if (!(error instanceof PaymentRefusal)) throw error;
        throw new ApiError(400, "invalid_request", error.message, error.field, error.code);
      }

      let settled: SettleResponse | null = null;
      if (!(await spent(chain, payment))) {
        // A wallet at its money limit is told before its payment moves, not after.
        limiter.check(owner, 0n);
        const why = await unpayable(chain, payment, requirements);
        if (why !== null) {
          return offer(
            reply,
            chain,
            owner,
            amountUsd,
            requirements,
            new ApiError(402, "invalid_request", `the payment cannot settle: ${why}`, null, "payment_invalid"),
          );
        }
        let verdict;
        try {
          verdict = await facilitator.verify(payment, requirements);
        } catch (error) {
          if (!(error instanceof FacilitatorUnavailable)) throw error;
          throw new ApiError(503, "facilitator_unavailable", error.message, null, "facilitator_unreachable");
        }
        if (!verdict.isValid) {
          return offer(
            reply,
            chain,
            owner,
            amountUsd,
            requirements,
            new ApiError(
              402,
              "invalid_request",
              `the facilitator refused the payment: ${verdict.invalidReason ?? "invalid"}`,
              null,
              "payment_invalid",
            ),
          );
        }
        try {
          settled = await facilitator.settle(payment, requirements);
        } catch (error) {
          if (!(error instanceof FacilitatorUnavailable)) throw error;
          throw new ApiError(
            503,
            "facilitator_unavailable",
            `${error.message}; the payment may have settled. Send the same request again: once it has, ` +
              "the request completes the credit",
            null,
            "settle_indeterminate",
          );
        }
        if (!settled.success) {
          const refused = new ApiError(
            402,
            "invalid_request",
            `the facilitator could not settle the payment: ${settled.errorReason ?? "failed"}`,
            null,
            "payment_failed",
          );
          return reply
            .code(402)
            .header(
              "payment-response",
              encodeHeader({
                success: false,
                errorReason: settled.errorReason ?? "failed",
                transaction: settled.transaction ?? "",
                network: requirements.network,
                payer: payment.authorization.from,
              }),
            )
            .header("x-vorq-retryable", "false")
            .send(errorBody(refused));
        }
      }

      // The money has moved. Every failure from here is retryable, and says so.
      try {
        // Raise the floor to the settlement's block, so the sweep's simulate
        // reads the transfer that funded the deposit address.
        if (settled !== null && settled.transaction !== "") {
          await chain.receipt(settled.transaction as Hex, RECEIPT_TIMEOUT_MS);
        }
        await credit(chain, owner, requirements.payTo);
      } catch (error) {
        throw sweepPending(settled, error);
      }
      return reply
        .code(200)
        .header(
          "payment-response",
          encodeHeader({
            success: true,
            transaction: settled?.transaction ?? "",
            network: requirements.network,
            payer: payment.authorization.from,
          }),
        )
        .send(await topupBody(chain, owner));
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
