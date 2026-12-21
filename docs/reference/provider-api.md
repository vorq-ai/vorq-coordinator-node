---
title: Provider API
description: Every /evm/* route, for the deployment, the job book, provider operations, asks, providers and the allowlist.
---

The request and response schema for every route on this page is in the [API reference](https://api.vorq.co/docs). This page covers the flow and what each refusal means.

Routes under `/evm/*`. The read routes are public and used by clients too; the write routes relay provider-signed messages. Encoding, headers, paging and body limits are in [API conventions](./conventions.md); the error envelope and retry rule are in [Errors](./errors.md).

## Deployment

### GET /evm/chain

The deployment parameters a client or provider needs to sign.

**Auth:** public · **Index-backed:** no (reads the chain)

`contracts.usdc` is the payment token, and `token_domain` its EIP-712 `name` and `version` for signing a deposit. `block_time_ms` is the node's poll interval. `fee_bps` is the protocol fee. `sync_consent_secs` is `JobRegistry.SYNC_CONSENT` (259200, 72 hours): a direct sync call's `expiry` is signing time plus this, and a session's lasts this long. [`GET /v1/sync/models`](./client-api.md#get-v1syncmodels) carries the same fields but `head_block` and `block_time_ms` as its `chain`, with `fee_bps` from the index.

**Errors:** `503 chain_unreachable` or `relay_unavailable` (`config_read`).

## Job book

### GET /evm/jobs

The job book, filtered. It ignores leases; a provider polls with [`POST /evm/poll`](#post-evmpoll).

**Auth:** public · **Index-backed:** yes · **Paged:** yes

`state=Cancelled` matches every ended job: cancelled, expired, failed or reclaimed. `provider` matches the jobs claimed by that provider. `min_rate_in` and `min_rate_out` keep jobs at or above those rates; `posted_before` keeps jobs posted at or before that block. The default `order` is `oldest`, by posting block. An open job's posting block is the index block when the coordinator accepted the order; a claimed job's is the block of its claim.

`state` and `ended_because` are as in [Job lifecycle](../concepts/job-lifecycle.md#states); an open job past `expires_at` reads as `3` / `5`. `provider_id`, `claimed_at`, `prompt_tok`, `cached_tok`, `completion_tok` and `rate_in_cached` are `"0"` until claimed or settled; the four usage fields are what settlement billed, after the contract's clamps. `gas_fee` is the relay gas fee in USD: the one an open order was quoted at, and the one the claim locked once claimed; the claim's relayer earns it when a claimed job settles, fails or is reclaimed. `fee` is the protocol fee in USD that settlement took on top of the charge, `"0"` for a job that did not settle.

On a coordinator whose escrow has lost keys, open undesignated jobs accepted before its current key custody are left out of the book.

**Errors:** `400` for a bad filter (`param` names it).

### POST /evm/poll

The provider's poll: every model it serves, in one request.

**Auth:** sign-in by a registered provider operator · **Index-backed:** yes · **Body limit:** 32 KiB

A missing sign-in answers `401` before the body is validated.

**Request**

```json
{
  "free": 7,
  "models": [
    { "model_id": 27, "free": 4, "min_rate_out": "1.35", "min_rate_in": "0.04" },
    { "model_id": 28, "free": 3, "min_rate_out": "0.6" }
  ]
}
```

- `free`: the slots you can start now, over every model.
- `models`: 1 to 64 entries, each `model_id` once and in the catalog. An entry's `free` is that model's share and the free slots recorded for it. `min_rate_out` and the optional `min_rate_in` are USD per 1M units; only jobs of that model at or above them are leased.

For each model the node records you as live with that entry's `free`. It then leases you the oldest matching open jobs you may claim (open bids, or designated to you) for `MATCH_LEASE_MS`, model by model in request order. A model takes at most its `free` less what you already hold on it, and one poll hands out at most the top-level `free` (capped at 1000) new leases. Every open job is a [held order](../concepts/matching-and-leases.md#held-orders) that your claim puts on chain. See [Matching and leases](../concepts/matching-and-leases.md). The provider id is resolved from the signed-in address on every poll.

**Response `200`**

```json
{ "jobs": [ … ], "capacity": 20, "as_of_block": 41234567 }
```

- `jobs`: every open job you hold on the models named, in the [`GET /evm/jobs`](#get-evmjobs) shape, ordered by posting block then `job_id`.
- `capacity`: your effective capacity, as [`GET /evm/providers/{id}`](#get-evmprovidersid) reports it; `null` until the index holds your registration.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `null` | A malformed body, a `model_id` named twice (`param` is `models`), a bad floor (`param` names it, e.g. `models[0].min_rate_out`), or a model not in the catalog (`param` is `models[i].model_id`; nothing is recorded or leased). |
| `401` | `invalid_sign_in` | No valid sign-in. |
| `403` | `not_registered` | The signed-in address operates no registered provider. |

```sh
curl -s -X POST "https://api.vorq.co/evm/poll" \
  -H "sign-in-with-x: $SIWX" -H 'content-type: application/json' \
  -d '{"free": 4, "models": [{"model_id": 3, "free": 4, "min_rate_out": "0"}]}'
```

### GET /evm/jobs/summary

Totals for one `owner`, overall and per model.

**Auth:** public · **Index-backed:** yes

`completed` counts settled jobs, and `escrowed` is what their claims lock, summed over all of them: each job's `cap`, the protocol fee on it at the current `fee_bps`, and its `gas_fee`.

### GET /evm/jobs/{job_id}

One job in the book's shape, plus `as_of_block`.

**Auth:** public · **Index-backed:** yes

**Errors:** `400` for a malformed id; `404` for an unknown job.

## Provider operations

### POST /evm/ops

Relay one signed provider op. The coordinator verifies the signature, simulates the transaction, sends it and waits for the receipt.

**Auth:** sign-in (any address; the op signature is the authority) · **Index-backed:** no · **Body limit:** 20 MiB

A missing sign-in answers `401` before the body is validated.

**Request:** a flat object with `op`, `signature` and the op's fields. `signature` is the provider wallet's signature over the op's signed message: [`Claim`](./signed-messages.md#claim), [`Settle`](./signed-messages.md#settle), [`Fail`](./signed-messages.md#fail), [`SetIdentity`](./signed-messages.md#setidentity) or [`RequestCapacity`](./signed-messages.md#requestcapacity).

```json
{ "op": "claim", "job_id": "0x…", "issued_at": 1786000000, "signature": "0x…" }
```

- `settle` takes `prompt_tok`, `cached_tok` and `completion_tok` (integers) and `rate_in_cached` (USD per 1M, a decimal string), all signed, and exactly one of `result` (the sealed result, base64, non-empty) and `result_cid` (the `vorq.cid` of a `result` upload by the signed-in address).
- The coordinator adds what the contract needs beyond the signed fields: `claim` carries the client's signed order from the coordinator's held order, and `settle` and `fail` carry the job's terms from its record, including the relayer that landed the claim. A claim with no open held order under `job_id` is refused `NotOpen`; a settle or fail with no record of the job, or whose claim is not indexed yet, `NotClaimed`.
- `claim`, `settle` and `fail` need `issued_at` within ±600 seconds of the node's clock. `set_identity` and `request_capacity` need `issued_at` greater than the last accepted one for that op and at most one hour ahead.

**Response `201`:** after the receipt. On `settle` only, `result_cid` is the IPFS CID the result was stored under.

**Errors**

| Status | Body or `code` | Cause |
| --- | --- | --- |
| `400` | `result_required`, `result_ambiguous`, `unknown_result`, or `null` | A malformed op (`param` names the field), or a missing, doubled or unknown result. |
| `401` | `invalid_sign_in` | No valid sign-in. Answered before the body is validated. |
| `403` | type `invalid_op_signature` | The signature does not recover to a registered provider. |
| `409` | `{"ok": false, "reason": "<ContractError>"}` | The chain refuses the op, for example `StaleOp`, `NotOpen`, `AtCapacity`, `InsufficientDeposit`, `TermsMismatch`, `SlaExpired`. A claim on an order quoted at another gas fee than the live one answers `GasFeeChanged`. When `reason` is `unknown`, `raw` carries the revert data. `x-vorq-retryable: false`. |
| `429`, `503`, `504` | | See [Errors](./errors.md). A `504` message names the route to poll. |

### POST /evm/simulate/claim

An advisory check before signing a claim, for a `job_id` and the provider wallet `address`. It reads the held order from the coordinator and every gate from the chain, not the index, so it is accurate while the index lags.

**Auth:** public · **Index-backed:** no

**Response `200`:** `{"ok": true}`, or `{"ok": false, "reason": …}` with the first failing check, in the contract's order: `NotOpen` (no open held order, or the id is already on chain), `SlaNotAllowed`, `AlreadyExpired`, `UnknownModel`, `ModelDisabled`, `UnknownProvider`, `NotListed`, `ModelNotAllowed`, `NotDesignated`, `AtCapacity`, `OwnerExiting` (the owner has requested its withdrawal), `GasFeeChanged` (the order was quoted at another gas fee), `InsufficientDeposit` (the owner's balance, less the locks of its other claims in flight, is below the lock). It does not check the signatures or the ±600-second window; `POST /evm/ops` simulates the real transaction.

Reads are pinned to the node's floor block and shared within it: a burst of checks — a batch's lines claimed one after another — reads the owner's balance, the fees and each provider gate once per block, and `getJob` once per job.

## Asks

### PUT /evm/asks

Publish a signed ask snapshot to the `AskRegistry`. See [Publish asks](../guides/publish-asks.md).

**Auth:** sign-in (any address; the snapshot signature is the authority) · **Index-backed:** no · **Body limit:** 32 KiB

A missing sign-in answers `401` before the body is validated.

**Request**

```json
{
  "snapshot": {
    "provider_id": 7,
    "signed_at": 1786000000,
    "quotes": [
      { "model_id": 3, "sla": 3600, "rate_in": "0.0015", "rate_out": "0.006", "rate_in_cached": "0.00075" }
    ]
  },
  "signature": "0x…"
}
```

- `snapshot.provider_id` must be the signer's provider id.
- `snapshot.signed_at` must be newer than the provider's latest snapshot and at most one hour ahead of the node's clock.
- Each quote sets the ask for its `(model_id, sla)`; both rates `0` withdraws it.
- `rate_in_cached` is optional and not signed: the cached input rate listed with the ask, at most `rate_in`. Absent lists `rate_in`.
- `signature` is the provider wallet's [`AskSnapshot`](./signed-messages.md#asksnapshot) signature.

**Response `200`:** after the publication is mined and confirmed.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `null` | A malformed field, with `param` naming it as a path such as `snapshot.quotes[3].rate_in`; `signed_at` too far ahead. |
| `401` | `invalid_sign_in` | No valid sign-in. Answered before the body is validated. |
| `403` | `invalid_signature` | The signature does not recover over the snapshot. |
| `403` | `not_registered` | The signer is not a registered provider. |
| `403` | `provider_mismatch` | The signer operates a different provider than `snapshot.provider_id`. |
| `409` | `stale_snapshot` | `signed_at` is not newer than the provider's latest. |
| `409` | `superseded` | A newer snapshot is already on chain. |
| `503` | `publication_skipped` | Mined, but the chain recorded no publication. Retry. |
| `504` | tx hash | No receipt within 60 seconds. The snapshot is stored; check `GET /evm/asks` rather than pushing it again. |

### GET /evm/asks

Published asks of listed providers.

**Auth:** public · **Index-backed:** yes · **Paged:** yes

```json
{
  "asks": [
    { "provider_id": 7, "model_id": 3, "sla": 3600, "rate_in": "0.0015", "rate_out": "0.006", "rate_in_cached": "0.00075" }
  ],
  "as_of_block": 123456
}
```

- `rate_in`, `rate_out` are the on-chain ask.
- `rate_in_cached` is the provider's listed rate for cached input, at most `rate_in`; equal to `rate_in` when it lists no discount. Settle signs the rate charged.

## Sync holds

A sync call is served by the provider's own endpoint and spends the caller's prepaid balance with nothing on chain per call. The provider locks the call's ceiling here before the first byte, and charges the metered usage when the call ends. Charges reach the chain in the settlement keeper's batches, each proposed and executed `syncDelay` later (see [Settlement](#settlement)).

Both doors are gated by the provider daemon's own sign-in, like the job poll: the signed-in address must operate a registered provider (`403 not_registered` otherwise).

### POST /sync/holds

Lock a sync call's ceiling out of the caller's available balance.

**Auth:** sign-in (a provider operator) · **Index-backed:** no

**Request**

```json
{ "payment": "<the caller's PAYMENT-SIGNATURE header, verbatim>", "model_id": 3, "units_in": 41000, "units_out": 4096 }
```

- `payment` is absent when the caller sent no `PAYMENT-SIGNATURE`: the answer is then `402 payment_required` with the requirement.
- The lock is priced from the provider's sync ask (`sla` `0`) for `model_id`: `cap = max(1, ceil((rate_in × units_in + rate_out × units_out) / 1M))`, and `lock = cap + floor(cap × fee_bps / 10000)`. No gas fee.

**The payment**

`payment` is standard base64 of UTF-8 JSON: an x402 v2 payment payload under the scheme `vorq-balance` ([signed messages](./signed-messages.md#the-vorq-balance-payment)).

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "vorq-balance", "network": "eip155:8453", "amount": "6060",
    "asset": "<payment token>", "payTo": "<JobRegistry>", "maxTimeoutSeconds": 300,
    "extra": { "name": "VORQ Jobs", "version": "2", "provider": 1, "consentSecs": 259200 }
  },
  "payload": { "owner": "0x…", "expiry": 1800259200, "nonce": "0x…", "signature": "0x…", "keySignature": "0x…" }
}
```

- `resource` and `extensions` may be present and are ignored; any other top-level key is refused.
- `accepted.scheme`, `network`, `asset`, `payTo` and `extra.provider` must be this coordinator's, for your registry id. `amount` is atomic, as x402 defines it: the most the call may cost, fee included, at least the lock. Other members of `accepted` are not checked.
- `payload` carries the `SyncCall` (`cap` is `accepted.amount`, `provider` is `accepted.extra.provider`) and its 65-byte key signature (`v` 27 or 28). No other keys.
  - **Direct call** (no `keySignature`): the signature recovers to `owner`, and `expiry` is signing time + `consentSecs`, within 5 minutes short and 1 minute past `now + consentSecs`.
  - **Session call**: `keySignature` is the wallet's `SyncKey` for the key that signed the call, under the call's `expiry`; at least `consentSecs / 2` must be left, and at most `consentSecs` plus 1 minute.
- `nonce` is accepted once per wallet: one payment pays for one call.
- A contract wallet cannot make sync calls: its signature does not recover.
- The call draws on the wallet's whole available balance. The coordinator keeps the signatures for its batch.

**Response `201`**

```json
{ "id": "6f1c…", "owner": "0x…", "lock": "0.00606", "expires_at": 1786001800 }
```

The hold reserves `lock` until it is charged or until `expires_at` (`SYNC_HOLD_SECS` after the lock).

Every `402` adds `accepts`, a list of the one requirement this call pays (`accepted` above, `amount` the lock), to the error envelope. Pass the body on, with the x402 envelope in `PAYMENT-REQUIRED`.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `no_sync_ask` | The provider publishes no ask with `sla` `0` for `model_id`, or has no listed `endpoint`. `param` is `model_id`. |
| `400` | `cap_overflow` | The ceilings price past a uint128. `param` is `units_out`. |
| `401` | `invalid_sign_in` | No valid sign-in from the daemon. |
| `402` | `payment_required` | No `payment`. |
| `402` | `invalid_payment` | The payment is malformed, for another requirement, below the lock, outside its expiry window, already used, or not signed by the wallet's key. The message says what failed. `param` is `payment`. |
| `402` | `insufficient_funds` | The wallet's available balance is under the lock. The body adds `owner`, `available`, `lock` and `topup_url` (`<PUBLIC_URL>/v1/deposits/x402/<owner>`). |
| `403` | `not_registered` | The signed-in address operates no provider. |
| `409` | `owner_exiting` | The caller requested its withdrawal; its holds already locked still charge. |
| `429`, `503` | | See [Errors](./errors.md). |

### POST /sync/holds/{id}/charge

Charge a hold with the call's metered usage.

**Auth:** sign-in (the hold's provider) · **Index-backed:** no

**Request**

```json
{ "prompt_tok": 812, "cached_tok": 512, "completion_tok": 230, "rate_in_cached": "0.075" }
```

`rate_in_cached` is the provider's cached-input rate, USD per 1M; `null` prices cached input at `rate_in`. The counts are clamped to the hold — `prompt_tok` to `units_in`, `cached_tok` to `prompt_tok`, `completion_tok` to `units_out` — and `rate_in_cached` to `rate_in`, then priced as settlement prices a job: `charge = min(cap, max(1, ceil((rate_in × (prompt − cached) + rate_in_cached × cached + rate_out × completion) / 1M)))`, `fee = floor(charge × fee_bps / 10000)`. All-zero counts charge `0`.

**Response `200`**

```json
{ "id": "6f1c…", "charge": "0.0018", "fee": "0.000018", "released": "0.004242" }
```

`charge + fee` stays reserved until its batch lands; `released` is free at once. A repeat on a charged hold answers `200` with the stored figures.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `null` | A malformed field, or `cached_tok` above `prompt_tok`. |
| `404` | `null` | Unknown id, or another provider's hold. |
| `409` | `hold_expired` | Not charged within `SYNC_HOLD_SECS`; the lock is released. |
| `401`, `403`, `503` | | As for `POST /sync/holds`. |

### Settlement

Every `SYNC_SETTLE_INTERVAL_SECS` the coordinator nets the charged holds since its last pass, one debit per owner and one credit per provider, and proposes them from the `settler` key with `JobRegistry.proposeSync(seq, debits, credits, proofs)`. Each debit is `Σ (charge + fee)`, each credit `Σ charge`, and the difference is the protocol fee. Each debit carries the owner's latest stored `SyncCall` signature as its proof, with the `SyncKey` signature when a session key signed it; the registry checks it is unexpired and recovers to the owner. Nothing moves at the proposal. Once it is the registry's `syncDelay` old (12 hours) and every batch before it has landed, the next pass executes it with `settleSync(seq, debits, credits, cuts)`. A batch carries at most 200 owners; a larger pass goes out as several batches. Your credit joins `earned` about 12 to 18 hours after the call and is paid out by the payout keeper.

The delay is the protection against a stolen settler key: a batch the coordinator did not build is logged at error level as soon as it is proposed, and every `setSettler` call voids every batch still pending, even one that sets the same address again (`settlerEpoch`). The coordinator then proposes its own batches again under the new key, with the latest stored proofs.

A wallet whose every signature has expired by the time its batch is proposed (the keeper was down for most of the consent) cannot be debited. Its calls are written off (`written_off` in [`GET /v1/sync/calls`](./client-api.md)) and logged at error level. Its charges come out of the batch's protocol fees first; only what the fees do not cover is cut from the credits of the providers that served it, in proportion.

A short wallet does not hold the batch up: its withdrawal paid out before its charges settled, or its balance was claimed by a job directly on chain. `settleSync` takes what the balance holds. The gap comes out of the batch's protocol fees. Only a gap larger than the fees is cut from provider credits, and then only from the providers that served the short wallets, in proportion to what each was owed from them (largest-remainder rounding, so the cuts sum to the gap exactly); when a write-off has already spent the fees, what those providers cannot bear comes out of every credit in proportion. Every other debit and credit settles in full. The coordinator logs each write-off at error level, except one whose settle was still unconfirmed when it restarted; the chain's `SyncDebited` logs record every debit.

## Providers and catalog

### GET /evm/providers

Registered providers, by id. `operator=0x…` keeps only the provider that address operates: an empty list when it operates none.

**Auth:** public · **Index-backed:** yes · **Paged:** yes

- `name` is the display name this coordinator gives the provider; `null` when it gives none. It is not on chain.
- `endpoint` is the provider's sync endpoint, a base URL with no path and no trailing slash, such as `https://vorq.provider.vorq.co`; `null` when it has none. The OpenAI base URL is `<endpoint>/v1`, and a caller signs in there for `domain` = the endpoint's host and `uri` = the endpoint. Set by this coordinator's operator; not on chain.
- `box_key` is the X25519 key designated orders are sealed to; `null` until set.
- `evidence` is the identity evidence published with `set_identity`, or `null`.
- `reputation` is `100`–`1000`.
- `capacity` is the effective capacity: `max(1, reputation × min(requested, ceiling) / 1000)`.
- `active_jobs` counts the jobs it currently holds claimed.

### GET /evm/providers/{id}

One provider plus `as_of_block`.

**Auth:** public · **Index-backed:** yes

**Errors:** `400` for an id that is not a uint32; `404` for an unknown provider.

### GET /evm/models

Every registered model, disabled ones included, in the shape of [`GET /v1/models`](./client-api.md#get-v1models).

### GET /evm/allowlist

Entries of the contracts' attestation allowlist.

**Auth:** public · **Index-backed:** yes · **Paged:** yes
