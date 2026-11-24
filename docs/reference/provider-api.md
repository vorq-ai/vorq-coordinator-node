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

`contracts.usdc` is the payment token, and `token_domain` its EIP-712 `name` and `version` for signing a deposit. `block_time_ms` is the node's poll interval. `fee_bps` is the protocol fee.

**Errors:** `503 chain_unreachable` or `relay_unavailable` (`config_read`).

## Job book

### GET /evm/jobs

The job book, filtered. With `free=N` it is also the provider's poll.

**Auth:** public; with `free`, a sign-in by a registered provider operator · **Index-backed:** yes · **Paged:** yes

`state=Cancelled` matches every ended job: cancelled, expired, failed or reclaimed. `provider` matches the jobs claimed by that provider. `min_rate_in` and `min_rate_out` keep jobs at or above those rates; `posted_before` keeps jobs posted at or before that block. The default `order` is `oldest`, by posting block. An open job's posting block is the index block when the coordinator accepted the order; a claimed job's is the block of its claim.

`state` and `ended_because` are as in [Job lifecycle](../concepts/job-lifecycle.md#states); an open job past `expires_at` reads as `3` / `5`. `provider_id`, `claimed_at`, `prompt_tok`, `cached_tok`, `completion_tok` and `rate_in_cached` are `"0"` until claimed or settled; the four usage fields are what settlement billed, after the contract's clamps. `gas_fee` is the relay gas fee in USD: the one an open order was quoted at, and the one the claim locked once claimed; the claim's relayer earns it when a claimed job settles, fails or is reclaimed. `fee` is the protocol fee in USD that settlement took on top of the charge, `"0"` for a job that did not settle.

**Provider poll.** `free=N` needs a sign-in by a registered provider operator, `state=Open` and a `model` in the catalog. The node records the provider as live for that model with `N` free slots, leases it up to `N` of the oldest matching jobs it may claim (open bids, or designated to it) for `MATCH_LEASE_MS`, counting leases it already holds, and returns only the jobs it holds. Every open job is a [held order](../concepts/matching-and-leases.md#held-orders) that the provider's claim puts on chain. See [Matching and leases](../concepts/matching-and-leases.md). The provider id is resolved from the signed-in address on every poll. Without `free`, the sign-in is ignored.

On a coordinator whose escrow has lost keys, open undesignated jobs accepted before its current key custody are left out of the book.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `null` | A bad filter (`param` names it); `free` without `state=Open` or `model`; a model not in the catalog. |
| `401` | `invalid_sign_in` | `free` without a valid sign-in. |
| `403` | `not_registered` | `free` from an address that operates no registered provider. |

```sh
curl -s "https://api.vorq.co/evm/jobs?state=Open&model=3&free=4" \
  -H "sign-in-with-x: $SIWX"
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

## Providers and catalog

### GET /evm/providers

Registered providers, by id. `operator=0x…` keeps only the provider that address operates: an empty list when it operates none.

**Auth:** public · **Index-backed:** yes · **Paged:** yes

- `name` is the display name this coordinator gives the provider; `null` when it gives none. It is not on chain.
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
