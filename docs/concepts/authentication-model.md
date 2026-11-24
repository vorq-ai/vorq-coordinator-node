---
title: Authentication model
description: Why the coordinator separates the sign-in from signatures, and which routes need which.
---

The coordinator uses two separate mechanisms, and neither stands in for the other.

- **Signatures carry authority.** Orders, deposits, cancels, provider ops, ask snapshots and key releases are EIP-712 messages signed by the actor. The contracts verify them, so nothing happens on chain that the actor did not sign. The coordinator checks each one first, so it never pays gas for a transaction the chain would refuse. A cancel ends an order that is not on chain yet, so the coordinator verifies that one itself.
- **The sign-in is a transport gate.** A `SIGN-IN-WITH-X` header says the caller controls an address. It never authorises anything on chain. It scopes private data (your uploads, batches and balance) and stops strangers from using the relay.

## The sign-in

The header is the x402 Sign-In-With-X header (CAIP-122): an EIP-4361 message and its signature, sent on every gated request. See [Auth API](../reference/auth-api.md) for the fields and rules.

- **Stateless.** The coordinator stores no session and no nonce. Any coordinator that lists the header's `domain` and runs on its chain accepts it.
- **Short-lived.** A header may live at most one hour and is reusable until it expires. Key signers typically sign 5-minute headers; a browser wallet signs one for an hour.
- **Bound.** `domain` must be one of the coordinator's `SIWX_DOMAINS`, and `chainId` the deployment chain, so a header for another site or chain is refused.
- **Any wallet.** An EOA signature is checked locally. A smart-contract wallet is checked on chain through ERC-1271, or ERC-6492 before it is deployed.

## Which routes need a sign-in

| Route | Sign-in |
| --- | --- |
| `GET /evm/jobs` with `free=N` | a registered provider operator |
| `POST /evm/ops` | any |
| `PUT /evm/asks` | any |
| `POST /v1/files`, `GET /v1/files/{id}`, `GET /v1/files/{id}/content` | any; files belong to the signed-in address |
| `POST /v1/batches`, `GET /v1/batches`, `GET /v1/batches/{id}`, `POST /v1/batches/{id}/cancel` | any; batches belong to the signed-in address |
| `GET /v1/balance` | any; answers the signed-in address's balance |
| `POST /v1/deposits` | any; the signature in the body is the authority |

Every other route is public, including `POST /v1/jobs`, `POST /v1/jobs/{id}/cancel`, `POST /evm/simulate/claim` and `POST /release`: there the signatures in the body are the authority. `GET /evm/providers?operator=<address>` is public too, so a provider can find its own id.

## Sign-in and signer are independent

On `POST /evm/ops` and `PUT /evm/asks`, the coordinator does not compare the signed-in address with the signer. A valid sign-in is never enough to relay a message someone else did not sign, and a message signed by a registered provider is valid whoever relays it. The one place the two meet is settlement by upload: a `result_cid` must name an upload made by the signed-in address.

## Replay protection

- Job ops (`Cancel`, `Claim`, `Settle`, `Fail`) carry `issuedAt` and must land within 600 seconds of it. The contract, or for a cancel the coordinator, also refuses to apply an op to a job in the wrong state.
- Provider-registry ops (`SetIdentity`, `RequestCapacity`) must carry an `issuedAt` strictly greater than the last accepted one, and at most one hour ahead.
- Ask snapshots must carry a `signedAt` newer than the provider's last, and at most one hour ahead.
- A deposit authorization carries a random nonce, and the payment token accepts each nonce once.
- A sign-in header is not single-use; its one-hour lifetime cap bounds a captured header.

Every signed type is listed in [Signed messages](../reference/signed-messages.md).
