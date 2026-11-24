---
title: Authenticate with a wallet
description: Sign a SIGN-IN-WITH-X header with a client or provider wallet and send it on the routes that need one.
---

A `SIGN-IN-WITH-X` header proves you control an address. You need one for file uploads, batches, the prepaid balance and every provider write. Posting and cancelling jobs need none: the order and cancel signatures are the authority there. See [Authentication model](../concepts/authentication-model.md).

There is no handshake. You build an EIP-4361 message, sign it with `personal_sign`, and send the fields and the signature as one header on every request until it expires.

## 1. Build the message

The fields, for a 5-minute header against `api.vorq.co` (`CHAIN_ID` from `GET /evm/chain`):

```sh
export DOMAIN=api.vorq.co
export NONCE=$(openssl rand -hex 8)
read ISSUED EXPIRES < <(jq -rn '(now|floor) as $t
  | [($t|todate), ($t+300|todate)] | map(sub("Z$"; ".000Z")) | join(" ")')
```

The message text, exactly as EIP-4361 lays it out. `ADDR` must be checksummed, as `cast wallet address` prints it. With no statement there are two blank lines before `URI:`:

```sh
export MSG="$DOMAIN wants you to sign in with your Ethereum account:
$ADDR


URI: https://$DOMAIN
Version: 1
Chain ID: $CHAIN_ID
Nonce: $NONCE
Issued At: $ISSUED
Expiration Time: $EXPIRES"
```

In TypeScript, viem's `createSiweMessage` from `viem/siwe` builds the same text from the same fields.

## 2. Sign it

```sh
export SIG=$(cast wallet sign "$MSG" --private-key "$KEY")
```

Any EIP-191 `personal_sign` works, including a browser wallet's and a smart-contract wallet's.

## 3. Build the header

```sh
export SIWX=$(jq -cn --arg d "$DOMAIN" --arg a "$ADDR" --arg c "eip155:$CHAIN_ID" \
  --arg n "$NONCE" --arg i "$ISSUED" --arg e "$EXPIRES" --arg s "$SIG" \
  '{domain:$d, address:$a, uri:("https://"+$d), version:"1", chainId:$c, type:"eip191",
    nonce:$n, issuedAt:$i, expirationTime:$e, signature:$s}' | base64 | tr -d '\n')
```

## 4. Send it

```sh
curl -s "$VORQ/v1/batches" -H "sign-in-with-x: $SIWX"
```

The same header works on every gated request until `expirationTime`. Sign a new one shortly before then. A `401` with `code: "invalid_sign_in"` names the field at fault in `param`.

## Providers

A provider signs in with its operator key, the same way. The poll, `GET /evm/jobs?free=N`, needs the operator to be registered in the `ProviderRegistry`; find your id with the public `GET /evm/providers?operator=$ADDR`.

## Troubleshooting

| Answer | Fix |
| --- | --- |
| `401`, `param: "domain"` | `domain` is not one this coordinator lists. Use the host you are calling. |
| `401`, `param: "uri"` | The host of `uri` is not `domain`. |
| `401`, `param: "chainId"` | Use `eip155:<chain_id>` from `GET /evm/chain`. |
| `401`, `param: "issuedAt"` or `"expirationTime"` | The header expired, starts in the future, lives over an hour, or a time is not `YYYY-MM-DDTHH:mm:ss.sssZ`. Sign a new one. |
| `401`, `param: "signature"` | The text you signed differs from the one the fields describe, or another key signed it. Compare with `vectors/siwx-v1.json`. |
| `403 not_registered` | The poll from an address with no registry id. Register the provider first. |

Full details: [Auth API reference](../reference/auth-api.md).
