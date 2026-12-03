import type { FastifyReply } from "fastify";
import { Type } from "typebox";
import { getAddress, hashTypedData, isAddress, type Hex } from "viem";
import { chainParams, type Chain, type ChainParams } from "../../chain/client.js";
import { recoversTo, recoverStrict } from "../../chain/owner-sig.js";
import type { Address, Addresses } from "../../config.js";
import { formatUsd } from "../../money.js";
import {
  CapOverflowError,
  EIP712_NAMES,
  EIP712_VERSION,
  syncCallTypedData,
  syncKeyTypedData,
  UINT128_MAX,
  type SyncCall,
} from "../../orders.js";
import { chargeOf, holdLock, type HoldTerms } from "../../sync.js";
import { MAX_TIMEOUT_SECONDS, networkOf } from "../../x402.js";
import { viewRead } from "../chain-failure.js";
import {
  addressOf,
  chainGate,
  requireChain,
  resolveProviderId,
  signerOf,
  signInGate,
  type App,
  type RouteDeps,
} from "../deps.js";
import { ApiError, badRequest, errorBody, isRetryable } from "../errors.js";
import { exitAtOf, fundsOf, ownerExiting, underOwnerFunds } from "../funding.js";
import { budgeted, pageOf, Paging } from "../paging.js";
import {
  ErrorEnvelope,
  errors,
  HexOut,
  Int,
  Nullable,
  SIGN_IN,
  Uint32,
  Usd,
  UsdOut,
} from "../schemas/common.js";
import { usdParam } from "../usd.js";

/**
 * The sync tier: a caller streams from a provider's own endpoint, and this node
 * keeps the ledger. Nothing goes on chain per call.
 *
 * ## The provider's two doors
 *
 * `POST /sync/holds` locks a call's ceiling out of the caller's balance;
 * `POST /sync/holds/{id}/charge` reports what the call used, keeps
 * `charge + fee` reserved and releases the rest. Both are gated by the
 * provider daemon's own sign-in, resolved to its registry id as the provider
 * poll is: the daemon signs nothing else, and the id is the whole identity.
 *
 * ## The caller's payment
 *
 * The hold body carries the caller's `PAYMENT-SIGNATURE` verbatim as
 * `payment`: an x402 v2 payment payload under the scheme `vorq-balance`
 * ({@link SYNC_SCHEME}). Its `accepted` is this node's requirement for the call
 * ({@link syncRequirementOf}); its `payload` a `SyncCall` signed for this
 * provider's id, `cap` = `accepted.amount` (atomic, fee included), single use
 * by its nonce. Two signers:
 *
 *   * the wallet's own key (direct): `expiry` = signing time + `SYNC_CONSENT`;
 *   * a session key (`keySignature` present): the wallet signed a `SyncKey`
 *     naming the key and the session's `expiry`, which the call carries; at
 *     least `SYNC_CONSENT / 2` must be left.
 *
 * Checked with plain `ecrecover` only, as `proposeSync` checks it, so no
 * payment is taken here that a batch would revert on: a contract wallet has
 * no sync. The call may draw on the whole available balance, and the row keeps
 * the signatures as the proof its batch carries.
 *
 * ```
 * POST /sync/holds
 * 201 {id, owner, lock, expires_at}
 * 400 no_sync_ask       no sync ask (sla 0) for this model, or no listed endpoint
 * 401 invalid_sign_in   the daemon's own sign-in
 * 402 payment_required  no payment                                 {error, accepts}
 * 402 invalid_payment   the payment is malformed, not for this requirement, outside its
 *                       consent window, already used, or not signed by the wallet's key {error, accepts}
 * 402 insufficient_funds {error, accepts, owner, available, lock, topup_url}
 * 403 not_registered    the daemon's address operates no provider
 * 409 owner_exiting     the wallet requested its withdrawal
 * 429 busy              too many funds decisions queued for the wallet RETRYABLE
 * 503                   the chain could not be read                    RETRYABLE
 *
 * POST /sync/holds/{id}/charge
 * 200 {id, charge, fee, released}     a repeat answers the stored figures
 * 404                   unknown id, or another provider's hold
 * 409 hold_expired      not charged within SYNC_HOLD_SECS
 * 429 busy              too many funds decisions queued for the wallet RETRYABLE
 * ```
 *
 * The lock and the charge are `JobRegistry`'s own arithmetic (`../../sync.ts`).
 * Check-and-lock runs under the owner's funds queue, which every other funds
 * decision for that owner also takes, so concurrent holds never exceed
 * `available`. An exiting wallet gets no new hold; one already locked still
 * charges, and the settlement interval puts that charge on chain before the
 * exit pays out.
 *
 * ## The caller's read
 *
 * `GET /v1/sync/calls`: every lock and charge of the signed-in wallet, newest
 * first. It is the wallet's only record of what each call was charged.
 *
 * All three sit outside the readiness gate: they read the chain and rows this
 * node writes itself.
 */

/** RFC 4122 text, as Postgres prints a `uuid`. */
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));

/** The x402 scheme a sync call pays under: a signed debit of the caller's VORQ balance. */
export const SYNC_SCHEME = "vorq-balance";

/** How old a direct call may be: its `expiry` at most this far short of a full consent. */
export const SYNC_CALL_MAX_AGE_SECS = 300n;

/** How far ahead of this node's clock a signer's may run. */
export const SYNC_CALL_SKEW_SECS = 60n;

/** The longest `payment` read; a real one is about 1 KB. */
const PAYMENT_MAX_LENGTH = 4096;

/** What a sync call pays: x402 v2 `PaymentRequirements` under {@link SYNC_SCHEME}. `amount` is atomic. */
export interface SyncRequirement {
  scheme: typeof SYNC_SCHEME;
  network: string;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; provider: number; consentSecs: number };
}

/**
 * The requirement for one call: its `lock` as `amount`, in the payment token,
 * to the registry that debits it, under the registry's EIP-712 domain, for
 * `providerId`, with the registry's `SYNC_CONSENT`.
 */
export function syncRequirementOf(
  addresses: Addresses,
  providerId: bigint,
  lock: bigint,
  consent: bigint,
): SyncRequirement {
  return {
    scheme: SYNC_SCHEME,
    network: networkOf(addresses.chainId),
    amount: lock.toString(),
    asset: getAddress(addresses.usdc),
    payTo: getAddress(addresses.jobRegistry),
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: {
      name: EIP712_NAMES.job,
      version: EIP712_VERSION,
      provider: Number(providerId),
      consentSecs: Number(consent),
    },
  };
}

/** A decoded payment: the `SyncCall`, its signature, and a session's `SyncKey` signature. */
export interface SyncPayment extends SyncCall {
  signature: Hex;
  keySignature: Hex | null;
}

/** `402 invalid_payment`: the payment, refused. */
const refusePayment = (message: string): ApiError =>
  new ApiError(402, "invalid_request", `payment: ${message}`, "payment", "invalid_payment");

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const TOP_KEYS = new Set(["x402Version", "accepted", "payload", "resource", "extensions"]);
const PAYLOAD_KEYS = new Set(["owner", "expiry", "nonce", "signature", "keySignature"]);
const HEX65 = /^0x[0-9a-fA-F]{130}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sameAddress = (value: unknown, address: Address): boolean =>
  typeof value === "string" && isAddress(value, { strict: false }) && getAddress(value) === address;

/**
 * `payment` decoded and checked against `requirement`: standard base64 of UTF-8
 * JSON; `x402Version` 2; `accepted` naming this scheme, network, token,
 * registry and provider, its `amount` a canonical atomic integer of at least
 * the requirement's; `payload` with exactly the SyncCall's members and an
 * optional `keySignature`. `resource` and `extensions` are ignored. Throws
 * `402 invalid_payment` naming what failed.
 */
export function decodeSyncPayment(payment: string, requirement: SyncRequirement): SyncPayment {
  if (
    payment.length > PAYMENT_MAX_LENGTH ||
    payment.length % 4 !== 0 ||
    !BASE64.test(payment) ||
    Buffer.from(payment, "base64").toString("base64") !== payment
  ) {
    throw refusePayment("must be one standard padded base64 value");
  }
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(Buffer.from(payment, "base64")));
  } catch {
    throw refusePayment("is not base64 of UTF-8 JSON");
  }
  if (!isObject(value)) throw refusePayment("must decode to a JSON object");
  const unknown = Object.keys(value).filter((key) => !TOP_KEYS.has(key));
  if (unknown.length > 0) throw refusePayment(`unknown key ${unknown[0]}`);
  if (value.x402Version !== 2) throw refusePayment("x402Version must be 2");

  const { accepted, payload } = value;
  if (!isObject(accepted)) throw refusePayment("accepted must be an object");
  const mismatch = (field: string) =>
    refusePayment(`accepted.${field} does not match this call's requirement; pay the requirement the 402 names`);
  if (accepted.scheme !== requirement.scheme) throw mismatch("scheme");
  if (accepted.network !== requirement.network) throw mismatch("network");
  if (!sameAddress(accepted.asset, requirement.asset)) throw mismatch("asset");
  if (!sameAddress(accepted.payTo, requirement.payTo)) throw mismatch("payTo");
  if (!isObject(accepted.extra) || accepted.extra.provider !== requirement.extra.provider) {
    throw mismatch("extra.provider");
  }
  const { amount } = accepted;
  if (typeof amount !== "string" || !/^(0|[1-9][0-9]*)$/.test(amount) || BigInt(amount) > UINT128_MAX) {
    throw refusePayment("accepted.amount must be an atomic integer string that fits a uint128");
  }
  const cap = BigInt(amount);
  if (cap < BigInt(requirement.amount)) {
    throw refusePayment(
      `accepted.amount ${amount} is below this call's lock of ${requirement.amount}; the rates or the fee ` +
        "may have changed: pay the requirement the 402 names",
    );
  }

  if (!isObject(payload)) throw refusePayment("payload must be an object");
  const extra = Object.keys(payload).filter((key) => !PAYLOAD_KEYS.has(key));
  if (extra.length > 0) throw refusePayment(`unknown key payload.${extra[0]}`);
  const { owner, expiry, nonce, signature, keySignature } = payload;
  if (typeof owner !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(owner)) {
    throw refusePayment("payload.owner must be a 0x-prefixed 20-byte address");
  }
  if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry <= 0) {
    throw refusePayment("payload.expiry must be unix seconds, a positive integer");
  }
  if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    throw refusePayment("payload.nonce must be 0x-prefixed 32-byte hex");
  }
  if (typeof signature !== "string" || !HEX65.test(signature)) {
    throw refusePayment("payload.signature must be 0x-prefixed 65-byte hex");
  }
  if (keySignature !== undefined && (typeof keySignature !== "string" || !HEX65.test(keySignature))) {
    throw refusePayment("payload.keySignature must be 0x-prefixed 65-byte hex");
  }
  return {
    owner: getAddress(owner) as Address,
    provider: requirement.extra.provider,
    cap,
    expiry: BigInt(expiry),
    nonce: nonce as Hex,
    signature: signature as Hex,
    keySignature: keySignature === undefined ? null : (keySignature as Hex),
  };
}

/**
 * Refuses, `402 invalid_payment`, a payment `proposeSync` would revert on. A
 * direct call's signature recovers to `owner`, `expiry` within
 * {@link SYNC_CALL_MAX_AGE_SECS} of `now + consent`; a session call's
 * signature recovers to a key whose `SyncKey{owner, key, expiry}` `owner`
 * signed, at least `consent / 2` left. Both at most
 * {@link SYNC_CALL_SKEW_SECS} past `now + consent`, and no code read.
 */
export async function verifySyncPayment(
  payment: SyncPayment,
  chainId: number,
  jobRegistry: Address,
  consent: bigint,
  now: bigint,
): Promise<void> {
  const session = payment.keySignature !== null;
  const earliest = session ? now + consent / 2n : now + consent - SYNC_CALL_MAX_AGE_SECS;
  if (payment.expiry < earliest) {
    throw refusePayment(
      session
        ? `expiry ${payment.expiry} leaves less than half of the ${consent} s consent; start a new session`
        : `expiry ${payment.expiry} is more than ${SYNC_CALL_MAX_AGE_SECS} s short of now + ${consent} s: ` +
            "the payment is stale or its consent is short; sign a fresh one for this call",
    );
  }
  if (payment.expiry > now + consent + SYNC_CALL_SKEW_SECS) {
    throw refusePayment(
      `expiry ${payment.expiry} is past now + ${consent} s + ${SYNC_CALL_SKEW_SECS} s; ` +
        "a consent lasts accepted.extra.consentSecs",
    );
  }
  const digest = hashTypedData(syncCallTypedData(chainId, jobRegistry, payment));
  const contractWallet = "a contract wallet cannot make sync calls";
  if (!session) {
    if (!(await recoversTo(digest, payment.signature, payment.owner))) {
      throw refusePayment(
        `the signature does not recover to ${payment.owner} with a 65-byte key signature (v 27 or 28); ${contractWallet}`,
      );
    }
    return;
  }
  const key = await recoverStrict(digest, payment.signature);
  if (key === null) {
    throw refusePayment("the signature does not recover with a 65-byte key signature (v 27 or 28)");
  }
  const grant = hashTypedData(syncKeyTypedData(chainId, jobRegistry, { owner: payment.owner, key, expiry: payment.expiry }));
  if (!(await recoversTo(grant, payment.keySignature!, payment.owner))) {
    throw refusePayment(
      `the keySignature does not recover to ${payment.owner} over SyncKey{key: ${key}, expiry: ${payment.expiry}} ` +
        `with a 65-byte key signature (v 27 or 28); ${contractWallet}`,
    );
  }
}

const noSyncAsk = (message: string): ApiError =>
  new ApiError(400, "invalid_request", message, "model_id", "no_sync_ask");

const notRegistered = (): ApiError =>
  new ApiError(
    403,
    "authentication",
    "the signed-in address is not a registered provider operator: holds are held by registry id",
    null,
    "not_registered",
  );

const RequirementBody = Type.Object(
  {
    scheme: Type.Literal(SYNC_SCHEME),
    network: Type.String({ description: "CAIP-2: `eip155:<chain id>`." }),
    amount: Type.String({ pattern: "^(0|[1-9][0-9]*)$", description: "The call's lock, atomic units (x402)." }),
    asset: HexOut("The payment token."),
    payTo: HexOut("The JobRegistry, which debits the balance."),
    maxTimeoutSeconds: Int(),
    extra: Type.Object({
      name: Type.String({ description: "The JobRegistry's EIP-712 domain name." }),
      version: Type.String({ description: "Its domain version." }),
      provider: Int("The provider id the SyncCall is signed for."),
      consentSecs: Int("JobRegistry.SYNC_CONSENT."),
    }),
  },
  { description: "x402 v2 `PaymentRequirements` under the `vorq-balance` scheme." },
);

const PaymentRequiredBody = Type.Object(
  {
    ...ErrorEnvelope.properties,
    accepts: Type.Array(RequirementBody, { description: "The one requirement this call pays." }),
    owner: Type.Optional(HexOut("insufficient_funds: the caller's wallet, checksummed.")),
    available: Type.Optional(UsdOut("insufficient_funds: the wallet's whole available balance.")),
    lock: Type.Optional(UsdOut("insufficient_funds: what this call would lock.")),
    topup_url: Type.Optional(
      Type.String({ description: "insufficient_funds: where the wallet tops up with an x402 `exact` payment." }),
    ),
  },
  { description: "`payment_required`, `invalid_payment` or `insufficient_funds`." },
);

const HoldBody = Type.Object({
  id: Type.String({ pattern: UUID }),
  owner: HexOut("The caller's wallet, checksummed."),
  lock: UsdOut("What the hold reserves until it is charged or expires: cap + cap × fee_bps / 10000."),
  expires_at: Int("Unix seconds: uncharged past this, the hold reserves nothing and refuses a charge."),
});

const HoldRequest = Type.Object({
  payment: Type.Optional(
    Type.String({ description: "The caller's `PAYMENT-SIGNATURE` header, verbatim; absent when it sent none." }),
  ),
  model_id: Uint32({ description: "The integer catalog id, as in the ask snapshot." }),
  units_in: Uint32({ minimum: 1, description: "The input ceiling." }),
  units_out: Uint32({ minimum: 1, description: "The output ceiling." }),
});

const ChargeBody = Type.Object({
  id: Type.String({ pattern: UUID }),
  charge: UsdOut("What the provider earns for the call."),
  fee: UsdOut("The protocol fee on the charge."),
  released: UsdOut("lock − charge − fee: no longer reserved."),
});

const SyncCallRow = Type.Object({
  id: Type.String({ pattern: UUID }),
  provider_id: Int(),
  model_id: Int(),
  rate_in: UsdOut("USD per 1M input units, from the provider's sync ask."),
  rate_out: UsdOut("USD per 1M output units, from the provider's sync ask."),
  units_in: Int(),
  units_out: Int(),
  lock: UsdOut(),
  state: Type.Union([
    Type.Literal("locked"),
    Type.Literal("expired"),
    Type.Literal("charged"),
    Type.Literal("settled"),
    Type.Literal("written_off"),
  ], {
    description:
      "`locked` reserves `lock`; `expired` reserves nothing; `charged` reserves `charge + fee` until " +
      "its batch lands; `settled` is on chain; `written_off` was never debited, because every signature " +
      "of the wallet had expired before its batch was proposed, and reserves nothing.",
  }),
  charge: Nullable(UsdOut()),
  fee: Nullable(UsdOut()),
  usage: Nullable(
    Type.Object({
      prompt_tok: Int(),
      cached_tok: Int(),
      completion_tok: Int(),
      rate_in_cached: UsdOut(),
    }, { description: "What was billed, clamped to the hold." }),
  ),
  created_at: Int("Unix seconds."),
  expires_at: Int("Unix seconds."),
  batch_seq: Nullable(Int("The settlement batch that carries the charge.")),
});

interface HoldRow {
  id: string;
  owner: Buffer;
  provider_id: bigint;
  model_id: bigint;
  rate_in: bigint;
  rate_out: bigint;
  units_in: bigint;
  units_out: bigint;
  lock: bigint;
  state: number;
  charge: bigint | null;
  fee: bigint | null;
  usage: { prompt_tok: number; cached_tok: number; completion_tok: number; rate_in_cached: string } | null;
  created_at: bigint;
  expires_at: bigint;
  batch_seq: bigint | null;
}

const termsOf = (row: HoldRow): HoldTerms => ({
  rateIn: BigInt(row.rate_in),
  rateOut: BigInt(row.rate_out),
  unitsIn: BigInt(row.units_in),
  unitsOut: BigInt(row.units_out),
});

export function syncRoutes(app: App, deps: RouteDeps): void {
  const { decimals } = deps.config.addresses;
  const providerGate = [chainGate(deps.chain), signInGate(deps)];

  let params: ChainParams | null = null;
  const paramsOf = (chain: Chain): ChainParams => (params ??= chainParams(chain, deps.config.addresses));
  const feeBpsOf = (chain: Chain): Promise<number> => viewRead("config_read", () => paramsOf(chain).feeBps());
  const consentOf = (chain: Chain): Promise<bigint> => viewRead("config_read", () => paramsOf(chain).syncConsent());

  /** The signed-in daemon's registry id, or `403 not_registered`. */
  async function providerOf(request: Parameters<typeof signerOf>[0]): Promise<bigint> {
    const providerId = await resolveProviderId(deps, signerOf(request));
    if (providerId === 0n) throw notRegistered();
    return providerId;
  }

  app.post(
    "/sync/holds",
    {
      onRequest: providerGate,
      schema: {
        tags: ["sync"],
        summary: "Lock a sync call's ceiling",
        description:
          "Provider door. Prices the lock from the sync ask (`sla` 0), then reads `payment`, the caller's " +
          "`PAYMENT-SIGNATURE`: an x402 v2 payload under the `vorq-balance` scheme, for this call's requirement, " +
          "carrying a `SyncCall` signed by the wallet's key, or by a session key the wallet signed a `SyncKey` " +
          "for. The call draws on the whole available balance. Every `402` carries the requirement in `accepts`.",
        security: SIGN_IN,
        body: HoldRequest,
        response: { 201: HoldBody, 402: PaymentRequiredBody, ...errors(400, 401, 403, 409, 429, 503) },
      },
    },
    async (request, reply) => {
      const chain = requireChain(deps.chain);
      const providerId = await providerOf(request);
      const modelId = BigInt(request.body.model_id);

      const [{ rows: endpoints }, { rows: asks }] = await Promise.all([
        deps.db.query<{ url: string }>("SELECT url FROM provider_endpoints WHERE provider_id = $1", [providerId]),
        deps.db.query<{ rate_in: bigint; rate_out: bigint }>(
          "SELECT rate_in, rate_out FROM asks_chain WHERE provider_id = $1 AND model_id = $2 AND sla = 0",
          [providerId, modelId],
        ),
      ]);
      if (endpoints.length === 0) throw noSyncAsk("this provider has no listed sync endpoint");
      const ask = asks[0];
      if (ask === undefined) throw noSyncAsk("this provider publishes no sync ask (sla 0) for model_id");

      const terms: HoldTerms = {
        rateIn: BigInt(ask.rate_in),
        rateOut: BigInt(ask.rate_out),
        unitsIn: BigInt(request.body.units_in),
        unitsOut: BigInt(request.body.units_out),
      };
      const feeBps = await feeBpsOf(chain);
      let lock: bigint;
      try {
        lock = holdLock(terms, feeBps);
      } catch (error) {
        if (!(error instanceof CapOverflowError)) throw error;
        throw new ApiError(400, "invalid_request", error.message, "units_out", "cap_overflow");
      }
      const { addresses } = deps.config;
      const consent = await consentOf(chain);
      const requirement = syncRequirementOf(addresses, providerId, lock, consent);

      if (request.body.payment === undefined) {
        const error = new ApiError(
          402,
          "invalid_request",
          `this call needs a payment: send PAYMENT-SIGNATURE for the requirement in accepts (${formatUsd(lock, decimals)} USD)`,
          null,
          "payment_required",
        );
        return paymentRequired(reply, error, requirement);
      }
      let payment: SyncPayment;
      try {
        payment = decodeSyncPayment(request.body.payment, requirement);
        await verifySyncPayment(payment, addresses.chainId, addresses.jobRegistry, consent, nowSeconds());
      } catch (error) {
        if (error instanceof ApiError && error.code === "invalid_payment") return paymentRequired(reply, error, requirement);
        throw error;
      }
      const owner = payment.owner;

      const ownerBytes = Buffer.from(owner.slice(2), "hex");
      const nonce = Buffer.from(payment.nonce.slice(2), "hex");
      const held = await underOwnerFunds(owner, async () => {
        const replayed = { kind: "replayed" } as const;
        const now = nowSeconds();
        const [exitAt, { rows: used }, funds] = await Promise.all([
          exitAtOf(chain, addresses.jobRegistry, owner),
          deps.db.query("SELECT 1 FROM sync_holds WHERE owner = $1 AND nonce = $2", [ownerBytes, nonce]),
          fundsOf(chain, deps.db, addresses.jobRegistry, owner, feeBps, now),
        ]);
        if (exitAt !== 0n) throw ownerExiting(owner, exitAt);
        if (used.length > 0) return replayed;
        if (funds.available < lock) return { kind: "short", available: funds.available } as const;
        const expiresAt = now + BigInt(deps.config.sync.holdSecs);
        // A nonce holds once per owner; a repeat another process inserted first inserts nothing.
        const { rows } = await deps.db.query<{ id: string }>(
          `INSERT INTO sync_holds (owner, provider_id, model_id, rate_in, rate_out, units_in, units_out,
                                   lock, created_at, expires_at, nonce, cap, expiry, sig, key_sig)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (owner, nonce) DO NOTHING RETURNING id`,
          [
            ownerBytes,
            providerId,
            modelId,
            terms.rateIn.toString(),
            terms.rateOut.toString(),
            terms.unitsIn,
            terms.unitsOut,
            lock.toString(),
            now,
            expiresAt,
            nonce,
            payment.cap.toString(),
            payment.expiry,
            Buffer.from(payment.signature.slice(2), "hex"),
            payment.keySignature === null ? null : Buffer.from(payment.keySignature.slice(2), "hex"),
          ],
        );
        const id = rows[0]?.id;
        if (id === undefined) return replayed;
        return { kind: "held", id, expiresAt } as const;
      });
      if (held.kind === "replayed") {
        return paymentRequired(
          reply,
          refusePayment("this payment already paid for a call, and one pays for one; sign a fresh one for this call"),
          requirement,
        );
      }
      if (held.kind === "short") {
        const error = new ApiError(
          402,
          "invalid_request",
          `${owner} has ${formatUsd(held.available, decimals)} available, short of this call's lock ` +
            `${formatUsd(lock, decimals)}; top up and call again`,
          null,
          "insufficient_funds",
        );
        return paymentRequired(reply, error, requirement, {
          owner,
          available: formatUsd(held.available, decimals),
          lock: formatUsd(lock, decimals),
          topup_url: `${deps.config.publicUrl}/v1/deposits/x402/${owner}`,
        });
      }
      return reply.code(201).send({
        id: held.id,
        owner,
        lock: formatUsd(lock, decimals),
        expires_at: held.expiresAt,
      });
    },
  );

  /** A `402`: the envelope, the call's requirement in `accepts`, and `extra` fields. */
  function paymentRequired(reply: FastifyReply, error: ApiError, requirement: SyncRequirement, extra: object = {}) {
    return reply
      .code(402)
      .header("x-vorq-retryable", String(isRetryable(error.type)))
      .send({ ...errorBody(error), accepts: [requirement], ...extra });
  }

  app.post(
    "/sync/holds/:id/charge",
    {
      onRequest: providerGate,
      schema: {
        tags: ["sync"],
        summary: "Charge a sync call",
        description:
          "Provider door. Prices the reported usage by the settlement rule, clamped to the hold, keeps " +
          "`charge + fee` reserved and releases the rest. All-zero counts charge 0. A repeat answers " +
          "the stored figures.",
        security: SIGN_IN,
        params: Type.Object({ id: Type.String({ pattern: UUID }) }),
        body: Type.Object({
          prompt_tok: Uint32({ description: "The backend's prompt token count." }),
          cached_tok: Uint32({ description: "Of those, cached; at most prompt_tok." }),
          completion_tok: Uint32({ description: "The backend's completion token count." }),
          rate_in_cached: Nullable(
            Usd({ description: "USD per 1M cached input units; null prices cached input at rate_in." }),
          ),
        }),
        response: { 200: ChargeBody, ...errors(400, 401, 403, 404, 409, 429, 503) },
      },
    },
    async (request) => {
      const chain = requireChain(deps.chain);
      const providerId = await providerOf(request);
      const { prompt_tok: promptTok, cached_tok: cachedTok, completion_tok: completionTok } = request.body;
      if (cachedTok > promptTok) throw badRequest("cached_tok must be at most prompt_tok", "cached_tok");
      const rateInCached =
        request.body.rate_in_cached === null
          ? null
          : usdParam(request.body.rate_in_cached, decimals, "rate_in_cached", true);
      const feeBps = await feeBpsOf(chain);

      const figures = (id: string, charge: bigint, fee: bigint, lock: bigint) => ({
        id,
        charge: formatUsd(charge, decimals),
        fee: formatUsd(fee, decimals),
        released: formatUsd(lock - charge - fee, decimals),
      });

      const notFound = () => new ApiError(404, "not_found", `no such hold: ${request.params.id}`);
      const { rows: owners } = await deps.db.query<{ owner: Buffer; provider_id: bigint }>(
        "SELECT owner, provider_id FROM sync_holds WHERE id = $1",
        [request.params.id],
      );
      const found = owners[0];
      if (found === undefined || BigInt(found.provider_id) !== providerId) throw notFound();

      // Under the owner's funds queue, as the hold door's check-and-lock is: a
      // hold expiring this second is either charged before a new hold reads the
      // reservation, or seen expired by both.
      return underOwnerFunds(addressOf(found.owner), () => deps.db.tx(async (tx) => {
        const { rows } = await tx.query<HoldRow>(
          "SELECT * FROM sync_holds WHERE id = $1 FOR UPDATE",
          [request.params.id],
        );
        const hold = rows[0];
        if (hold === undefined) throw notFound();
        const lock = BigInt(hold.lock);
        if (hold.state !== 0) {
          return figures(hold.id, BigInt(hold.charge ?? 0n), BigInt(hold.fee ?? 0n), lock);
        }
        if (BigInt(hold.expires_at) <= nowSeconds()) {
          throw new ApiError(
            409,
            "invalid_request",
            `hold ${hold.id} expired at ${hold.expires_at} uncharged; its lock is released`,
            null,
            "hold_expired",
          );
        }
        const priced = chargeOf(
          termsOf(hold),
          lock,
          {
            promptTok: BigInt(promptTok),
            cachedTok: BigInt(cachedTok),
            completionTok: BigInt(completionTok),
            rateInCached,
          },
          feeBps,
        );
        await tx.query(
          "UPDATE sync_holds SET state = 1, charge = $2, fee = $3, usage = $4 WHERE id = $1",
          [
            hold.id,
            priced.charge.toString(),
            priced.fee.toString(),
            JSON.stringify({
              prompt_tok: Number(priced.billed.promptTok),
              cached_tok: Number(priced.billed.cachedTok),
              completion_tok: Number(priced.billed.completionTok),
              rate_in_cached: priced.billed.rateInCached.toString(),
            }),
          ],
        );
        return figures(hold.id, priced.charge, priced.fee, lock);
      }));
    },
  );

  app.get(
    "/v1/sync/calls",
    {
      onRequest: signInGate(deps),
      schema: {
        tags: ["sync"],
        summary: "The signed-in wallet's sync calls",
        description: "Every lock and charge of the wallet, newest first.",
        security: SIGN_IN,
        querystring: Type.Object({ ...Paging }),
        response: { 200: Type.Object({ owner: HexOut(), calls: Type.Array(SyncCallRow) }), ...errors(400, 401) },
      },
    },
    async (request, reply) => {
      const page = pageOf(request.query);
      const signer = signerOf(request);
      const now = nowSeconds();
      const { rows } = await deps.db.query<HoldRow>(
        `SELECT * FROM sync_holds WHERE owner = $1
          ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [signer, page.limit, page.offset],
      );
      return {
        owner: addressOf(signer),
        calls: budgeted(rows, page, reply, (row) => syncCall(row, now)),
      };
    },
  );

  function syncCall(row: HoldRow, now: bigint) {
    const state =
      row.state === 3
        ? "written_off"
        : row.state === 2
          ? "settled"
          : row.state === 1
            ? "charged"
            : BigInt(row.expires_at) <= now
              ? "expired"
              : "locked";
    const usd = (value: bigint | null) => (value === null ? null : formatUsd(BigInt(value), decimals));
    return {
      id: row.id,
      provider_id: row.provider_id,
      model_id: row.model_id,
      rate_in: formatUsd(BigInt(row.rate_in), decimals),
      rate_out: formatUsd(BigInt(row.rate_out), decimals),
      units_in: row.units_in,
      units_out: row.units_out,
      lock: formatUsd(BigInt(row.lock), decimals),
      state,
      charge: usd(row.charge),
      fee: usd(row.fee),
      usage:
        row.usage === null
          ? null
          : {
              prompt_tok: row.usage.prompt_tok,
              cached_tok: row.usage.cached_tok,
              completion_tok: row.usage.completion_tok,
              rate_in_cached: formatUsd(BigInt(row.usage.rate_in_cached), decimals),
            },
      created_at: row.created_at,
      expires_at: row.expires_at,
      batch_seq: row.batch_seq,
    };
  }
}
