---
title: Signed messages
description: Every EIP-712 domain and type the coordinator verifies, and where each is used.
---

The wallet sign-in is not EIP-712: it is an EIP-4361 message signed with `personal_sign`, described in [Auth API](./auth-api.md).

Every write is authorised by an EIP-712 signature, `0x`-hex. Field widths below are the contracts' own. `GET /evm/chain` returns the chain id and contract addresses the domains need.

## Owner signatures

`Order`, `Cancel` and the deposit's `ReceiveWithAuthorization` are signed by the owner, and the owner may be a key or a contract wallet. The coordinator checks them as the contracts do, at its latest proven block:

- **No code at `owner`:** exactly 65 bytes, `v` 27 or 28, recovering to `owner`. Any other length is refused `409 wallet_not_deployed`: a contract wallet must be deployed before it deposits, orders or cancels.
- **Code at `owner`** (a smart account, or an EIP-7702 delegation): ERC-1271 `isValidSignature(digest, signature)`, called with 40 000 gas from the `JobRegistry`, must return `0x1626ba7e`.

An owner signature is at most 896 bytes. Provider signatures are exactly 65 bytes.

## Domains

| Domain `name` | `version` | `chainId` | `verifyingContract` | Types |
| --- | --- | --- | --- | --- |
| `VORQ Jobs` | `2` | deployment chain | `JobRegistry` | `Order`, `Cancel`, `SyncCall`, `SyncKey`, `Claim`, `Settle`, `Fail` |
| `VORQ Providers` | `2` | deployment chain | `ProviderRegistry` | `SetIdentity`, `RequestCapacity` |
| `VORQ Asks` | `2` | deployment chain | `AskRegistry` | `AskSnapshot` |
| payment token's `token_domain.name` | `token_domain.version` | deployment chain | payment token | `ReceiveWithAuthorization` |
| `VORQ Escrow` | `1` | deployment chain | *(none)* | `Release`, `HandoverAuth` |

At boot the coordinator checks the job, provider, ask and payment-token domains against each contract's `DOMAIN_SEPARATOR` and refuses to start on a mismatch.

## Job registry

### Order

```
Order(address owner,bytes32 c,uint32 modelId,uint32 slaSecs,uint128 rateIn,uint128 rateOut,uint32 unitsIn,uint32 unitsOut,uint32 designated,uint64 expiresAt)
```

Signed by the owner. Used by [`POST /v1/jobs`](./client-api.md#post-v1jobs); the coordinator holds it and the provider's `claim` carries it on chain, where the contract checks it. `owner` is signed so that one key behind two wallets cannot sign an order both are charged for. `taskCid` is not signed: the coordinator mints it when it stores the container. `rateIn` and `rateOut` are the body's USD rates times 10^decimals: `"0.05"` is signed as `50000` (see [Conventions](./conventions.md#numbers)).

### Cancel

```
Cancel(bytes32 jobId,uint64 issuedAt)
```

Signed by the owner. Used by [`POST /v1/jobs/{id}/cancel`](./client-api.md#post-v1jobsidcancel), where the coordinator checks it against the held order's owner. `issuedAt` within ±600 seconds.

### SyncCall

```
SyncCall(address owner,uint32 provider,uint128 cap,uint64 expiry,bytes32 nonce)
```

Signed once per sync call, by the owner's key or by a session key, and sent to the provider in the `PAYMENT-SIGNATURE` header ([the `vorq-balance` payment](#the-vorq-balance-payment)). `provider` is the serving provider's id, `cap` the most the call may cost in atomic units, fee included, `nonce` random and single use. `expiry` is signing time + `sync_consent_secs` for a direct call, the session's `expiry` for a session call. A 65-byte signature only: the registry checks the latest one per debited wallet at `proposeSync` with plain `ecrecover`, so a contract wallet cannot make sync calls.

### SyncKey

```
SyncKey(address owner,address key,uint64 expiry)
```

Signed by the owner, once per browser session: it lets `key`, a throwaway key, sign the owner's `SyncCall`s that carry this `expiry`. The coordinator takes a session call with at least `sync_consent_secs / 2` left. 65 bytes, plain `ecrecover`, as `SyncCall`.

### The vorq-balance payment

`PAYMENT-SIGNATURE` for a sync call is standard base64 of UTF-8 JSON, an x402 v2 payment payload:

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "vorq-balance", "network": "eip155:<chain id>", "amount": "<cap, atomic>",
    "asset": "<payment token>", "payTo": "<JobRegistry>", "maxTimeoutSeconds": 300,
    "extra": { "name": "VORQ Jobs", "version": "2", "provider": 1, "consentSecs": 259200 }
  },
  "payload": { "owner": "0x…", "expiry": 1800259200, "nonce": "0x…", "signature": "0x…", "keySignature": "0x…" }
}
```

It maps to `SyncCall` as `owner`, `expiry` and `nonce` from `payload`, `cap` = `accepted.amount`, `provider` = `accepted.extra.provider`. `signature` is the `SyncCall` signature; `keySignature`, present only for a session, is the owner's `SyncKey` naming the key that made `signature`, under the same `expiry`. `amount` is atomic because x402 defines it so. A `402` from the provider names the requirement (`accepted`) in `accepts`; [`POST /sync/holds`](./provider-api.md#post-syncholds) lists every check.

### Claim

```
Claim(bytes32 jobId,uint64 issuedAt)
```

Signed by the provider wallet. `op: "claim"` on [`POST /evm/ops`](./provider-api.md#post-evmops). `issuedAt` within ±600 seconds.

### Settle

```
Settle(bytes32 jobId,uint32 promptTok,uint32 cachedTok,uint32 completionTok,uint128 rateInCached,uint64 issuedAt)
```

Signed by the provider wallet. `op: "settle"`. The four usage members are the backend's prompt, cached and completion counts and the cached input rate in atomic units; the body carries them as `prompt_tok`, `cached_tok`, `completion_tok` and `rate_in_cached` (USD per 1M). The contract clamps them; see [When funds move](../concepts/job-lifecycle.md#when-funds-move). `resultCid` is not signed: the coordinator mints it when it stores the result. `issuedAt` within ±600 seconds.

### Fail

```
Fail(bytes32 jobId,uint64 issuedAt)
```

Signed by the provider wallet. `op: "fail"`. `issuedAt` within ±600 seconds.

## Provider registry

### SetIdentity

```
SetIdentity(bytes32 boxKey,bytes evidence,uint64 issuedAt)
```

Signed by the provider wallet. `op: "set_identity"`. `issuedAt` greater than the last accepted `SetIdentity` and at most one hour ahead.

### RequestCapacity

```
RequestCapacity(uint32 n,uint64 issuedAt)
```

Signed by the provider wallet. `op: "request_capacity"`. `issuedAt` greater than the last accepted `RequestCapacity` and at most one hour ahead.

## Ask registry

### AskSnapshot

```
AskSnapshot(uint32 providerId,uint64 signedAt,Ask[] quotes)
Ask(uint32 modelId,uint32 sla,uint128 rateIn,uint128 rateOut)
```

Signed by the provider wallet. Used by [`PUT /evm/asks`](./provider-api.md#put-evmasks). At most 64 quotes; `signedAt` newer than the provider's last and at most one hour ahead. `rateIn` and `rateOut` are the body's USD rates times 10^decimals, as in `Order`.

## Deposit

### ReceiveWithAuthorization

```
ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)
```

EIP-3009, in the payment token's own domain. Signed by the owner as `auth_sig` on [`POST /v1/deposits`](./client-api.md#post-v1deposits).

| Field | Value |
| --- | --- |
| `from` | the depositing `owner` |
| `to` | the `JobRegistry` |
| `value` | the body's USD `value` times 10^decimals, deposit fee included |
| `validAfter` | `0` |
| `validBefore` | the body's `valid_before` |
| `nonce` | the body's `nonce`, 32 random bytes |

The payment token checks `auth_sig` itself, by ERC-1271 for an owner with code. Each authorization can be used once.

## Escrow

### Release

```
Release(bytes32 jobId,bytes seedWrap,bytes32 ctHash,bytes32 responsePubkey,uint64 issuedAt)
```

Signed by the claiming provider's wallet. Used by [`POST /release`](./escrow-api.md#post-release). `issuedAt` within ±600 seconds.

### HandoverAuth

```
HandoverAuth(bytes32 channelPubkey,uint64 issuedAt)
```

Signed with an `OPERATOR_KEY`. Used by [`POST /handover`](./escrow-api.md#post-handover) between development-mode instances.
