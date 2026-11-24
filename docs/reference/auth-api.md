---
title: Auth API
description: The SIGN-IN-WITH-X request header, its fields and the rules the coordinator applies.
---

There are no auth routes. A gated request carries one header, the x402 Sign-In-With-X header (CAIP-122, with EIP-4361 text for `eip155` accounts), and the coordinator verifies it on every request. Nothing is stored. See [Authenticate with a wallet](../guides/authenticate-with-a-wallet.md) for a walkthrough and [Authentication model](../concepts/authentication-model.md) for what a sign-in does and does not grant.

## The header

```
SIGN-IN-WITH-X: base64(JSON)
```

| Field | Value |
| --- | --- |
| `domain` | The API host you call, as `host[:port]`, such as `api.vorq.co`. Must be one of the coordinator's `SIWX_DOMAINS`. |
| `address` | The signing account. An EOA or a smart-contract wallet. |
| `uri` | A URI whose host is `domain`, such as `https://api.vorq.co`. |
| `version` | `"1"` |
| `chainId` | `"eip155:<id>"`, the deployment chain. `GET /evm/chain` returns it. |
| `type` | `"eip191"` |
| `nonce` | At least 8 letters or digits. Any value; the coordinator keeps no nonce store. |
| `issuedAt` | ISO 8601 UTC with milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. |
| `expirationTime` | Same format. Required. |
| `statement` | Optional. One line. |
| `signature` | The EIP-191 `personal_sign` signature over the EIP-4361 message built from the fields above. |

No other field is accepted. The message text is the one viem's `createSiweMessage` builds from these fields; `vectors/siwx-v1.json` holds exact examples.

A header is reusable until it expires. Sign a new one before then.

## Rules

Applied in this order. The first that fails answers `401` with `code: "invalid_sign_in"` and `param` naming the field at fault (`sign-in-with-x` when the header is missing or cannot be decoded).

1. `domain` is listed in `SIWX_DOMAINS`, and the host of `uri` equals `domain`.
2. `chainId` is the deployment chain.
3. `issuedAt` is no more than 60 seconds in the future, `expirationTime` is in the future, and `expirationTime − issuedAt` is at most 3600 seconds.
4. The signature recovers to `address`. If it does not, the coordinator asks the chain: ERC-1271 over the EIP-191 hash for a deployed contract wallet, ERC-6492 for one not yet deployed. A chain read that fails answers `503`, retryable, not `401`.

**Errors**

| Status | `code` | Cause |
| --- | --- | --- |
| `401` | `invalid_sign_in` | Any rule above. `param` names the field. |
| `503` | `relay_unavailable` (`owner_code_read`, `owner_signature_read`, `sign_in_read`), `chain_unreachable` | A contract-wallet signature could not be checked on chain: the address's code, its ERC-1271 answer, or the ERC-6492 check. Retryable. |

## Providers

The provider poll, `GET /evm/jobs?free=N`, resolves the signed-in address to its `ProviderRegistry` id on every request and answers `403 not_registered` when there is none. To look up the id at startup, call `GET /evm/providers?operator=<address>` (public).
