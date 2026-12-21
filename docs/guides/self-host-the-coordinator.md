---
title: Self-host the coordinator
description: Run your own coordinator against a VORQ deployment, with Postgres, an RPC endpoint and an object store.
---

## Requirements

- Node.js 22 or newer, or Docker.
- PostgreSQL 16 or newer. Migrations refuse older versions.
- A JSON-RPC endpoint for the chain the VORQ contracts are deployed on.
- An S3-compatible object store that pins each object to IPFS and returns its CID, either as a `CID` element in the `CompleteMultipartUpload` response or as an `x-amz-meta-cid` response header. A plain S3 bucket does not mint CIDs, and every upload through it fails.
- A relayer account (`RELAYER_KEY`) funded with ETH. It pays the gas for every relayed transaction and earns the gas and deposit fees of what it lands.
- The settler account (`SETTLER_KEY`): the address the `JobRegistry` curation set as `settler`, funded with ETH. It proposes and settles the sync batches and nothing else.
- A CDP API key (`CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`) for the x402 facilitator that settles top-ups, or `X402_FACILITATOR_URL` pointing at another facilitator.
- The deployment's address book (see [Configuration](../reference/configuration.md#address-book)).

## 1. Get the code and a database

```sh
git clone https://github.com/vorq-ai/vorq-coordinator-node.git
cd vorq-coordinator-node
npm install
docker compose -f compose.dev.yml up -d   # Postgres 16 on localhost:5433, user/password/db: vorq
```

## 2. Start it

```sh
ADDRESSES_FILE=./addresses.json \
DATABASE_URL=postgres://vorq:vorq@localhost:5433/vorq \
RPC_URL=https://rpc.example.com \
RELAYER_KEY=0x… \
SETTLER_KEY=0x… \
SIWX_DOMAINS=api.example.com \
PUBLIC_URL=https://api.example.com \
CDP_API_KEY_ID=… CDP_API_KEY_SECRET=… \
PIN_S3_ENDPOINT=https://s3.example.com PIN_S3_KEY=… PIN_S3_SECRET=… PIN_S3_BUCKET=vorq \
npm start
```

The server listens on port `8402`. Every variable is listed in [Configuration](../reference/configuration.md).

### With Docker

```sh
docker build -t vorq-coordinator .
docker run -p 8402:8402 \
  -e ADDRESSES_JSON="$(cat addresses.json)" \
  -e DATABASE_URL=… -e RPC_URL=… -e RELAYER_KEY=… -e SETTLER_KEY=… -e SIWX_DOMAINS=… -e PUBLIC_URL=… \
  -e CDP_API_KEY_ID=… -e CDP_API_KEY_SECRET=… \
  -e PIN_S3_ENDPOINT=… -e PIN_S3_KEY=… -e PIN_S3_SECRET=… -e PIN_S3_BUCKET=… \
  vorq-coordinator
```

The image runs as an unprivileged user, listens on `0.0.0.0:$PORT` and has a `HEALTHCHECK` on `/readyz`.

## 3. Wait for it to be ready

On boot the node:

1. Applies database migrations.
2. Checks the EIP-712 domains of the payment token and the three registries against the chain, and exits on a mismatch.
3. With `ESCROW_MODE=mock`, checks escrow key retention against the chain's limits.
4. Starts listening.
5. Indexes contract events from its last indexed block, or from the address book's `deployBlock` on an empty database.

Until the index is within `READY_LAG_BLOCKS` of the head, `/healthz` is `200`, `/readyz` is `503` and index-backed routes answer `503 not_ready`. A first replay can take minutes. Use `/healthz` for liveness and `/readyz` for readiness. If the replay fails, the process exits non-zero so a supervisor can restart it.

## 4. Set up the object store

The node uploads every payload as a multipart upload and aborts it when a request fails. An upload interrupted by a crash or a dropped connection can stay incomplete; add an `AbortIncompleteMultipartUpload` lifecycle rule (or your store's equivalent) with a one-day expiry.

The node deletes unattached uploads after 300 seconds and every object older than `FILE_RETENTION_SECONDS`. See [Payloads and file retention](../concepts/payloads-and-file-retention.md).

## 5. Serve browsers (optional)

Set `CORS_ORIGINS` to the exact origins of your web apps:

```sh
CORS_ORIGINS=https://app.example.com,http://localhost:3000
```

Unset, the node sends no CORS headers.

## Keep it running

- **Relayer balance.** When the relayer runs out of ETH, relayed writes answer `503 relay_unavailable` with `code: "relayer_funds"`. Top it up. Fee earnings arrive in the payment token, not in ETH.
- **Reclaims.** The node calls `reclaim` once a minute for claimed jobs past their SLA, so clients are refunded even when nobody else acts.
- **Payouts.** Every `PAYOUT_INTERVAL_MS` (daily by default) the node relays `payProvider` for each provider with earnings, paid to its current operator key, then `payRelayer` for its own relayer account, and then `payTreasury`. The relayer pays the gas of each payout.
- **Fee earnings.** Your relayer earns the `gas_fee` of every job whose claim it landed, on every exit (settle, fail or reclaim, whoever relays the exit), and the `deposit_fee` of every deposit it landed. The protocol fee goes to the treasury. `relayerEarned(<relayer>)` on the `JobRegistry` reads what is owed. `payRelayer` pays it to the relayer account itself, so sweep the payment token from that account to wherever you keep it.
- **Sync settlement.** Every `SYNC_SETTLE_INTERVAL_SECS` (every 3 hours by default) the node nets the charged sync calls into batches, proposes each from the settler account with `proposeSync`, and executes it with `settleSync` once the registry's `syncDelay` has passed. The settler pays their gas; fund it with ETH. Nothing else is sent for sync: a wallet's first call needs no transaction. Every call is signed and its batch carries the wallet's latest signature, which a browser session's call holds for at least half of `SYNC_CONSENT` (72 hours), so the node refuses to start when `SYNC_HOLD_SECS + 2 × SYNC_SETTLE_INTERVAL_SECS + syncDelay + 1 hour` exceeds the lesser of the 24-hour exit delay and 36 hours. The database is the ledger of every charge, and holds the signatures its batches carry, until its batch lands, so back it up. A wallet whose balance is below its debit is settled for what the balance holds, and the shortfall is written off against the batch's fees (then against the providers that served it); each write-off is logged at error level with the batch's `seq`, the wallet, what it owed and what it paid, except one whose settle was still unconfirmed when the node restarted: the chain's `SyncDebited` logs are its record. A wallet whose every signature expired before its batch was proposed cannot be debited: its calls are written off the same way and logged at error level.
- **A stolen settler key.** The node logs an error when a batch it did not build is proposed (`ALARM: sync batch … the settler key is compromised`). Replace the settler with `setSettler` from the curation Safe before that batch's `syncDelay` passes, then restart the node with the new `SETTLER_KEY`: every pending batch is void and the node proposes its own again, with the latest stored signatures. The deadline is `syncDelay` (12 hours) from the forged proposal: after it, that batch can settle.
- **Provider endpoints.** A provider's sync endpoint is set by hand, as its display name is, and no route writes it: `INSERT INTO provider_endpoints (provider_id, url) VALUES (42, 'https://vorq.provider.vorq.co') ON CONFLICT (provider_id) DO UPDATE SET url = EXCLUDED.url;`. The URL is a bare origin: no path, no trailing slash. Until it is set the provider's sync holds are refused `no_sync_ask`.
- **The indexed fee.** A node started on an empty database indexes `fee_bps` from the `JobRegistry`'s `FeesChanged` events and needs nothing. A database indexed by a version before `chain_fees` existed is past the constructor's event, so seed the row once after upgrading, with `fee_bps` from `GET /evm/chain`: `INSERT INTO chain_fees (id, fee_bps) VALUES (1, 100) ON CONFLICT (id) DO NOTHING;`. It never overwrites a fee the index already holds, and every later `setFees` replaces it. Until it is seeded, `GET /v1/sync/models` answers `503 not_ready`.
- **Model limits.** A model's limits on `/v1/models` and `/v1/sync/models` are set by hand too, and each reads `null` until set: `UPDATE models SET context_length = 1048576, max_output_tokens = 131072, input_modalities = '{text,image}', supported_parameters = '{tools}' WHERE model_id = 28;`. `models` is rebuilt from the chain, so a rebuild drops them: set them again after one.
- **Reorgs.** If `/readyz` reports `reason: "reorg"`, rebuild the index: see [Recover from a reorg](./recover-from-a-reorg.md).
- **Open bids.** To accept open-bid orders, run the escrow: see [Run the escrow](./run-the-escrow.md).
- **Error reporting.** Set `SENTRY_DSN` to report errors. The Docker image preloads the reporter; with `npm start` it is preloaded too.
