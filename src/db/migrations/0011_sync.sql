-- The sync tier: a provider's public endpoint, and the ledger of sync calls.
--
-- `provider_endpoints` is the base URL a provider serves its OpenAI-compatible
-- endpoint at (`https://<name>.provider.vorq.co`, no path, no trailing slash). NOT derived
-- from chain: an operator sets it by hand, as `provider_names`, and no route or
-- reducer writes it. A provider without one takes no sync hold.
CREATE TABLE IF NOT EXISTS provider_endpoints (
  provider_id BIGINT PRIMARY KEY,
  url TEXT NOT NULL CHECK (url ~ '^https?://[^/?#]+$')
);
ALTER TABLE provider_endpoints ENABLE ROW LEVEL SECURITY;

-- One row per sync call: the lock a provider asked for, then the charge it
-- reported. The ledger of record until the call's charge lands in a
-- `settleSync` batch; no request content is stored. NOT derived from chain.
--
--   state 0 locked: reserves `lock` until `expires_at` (expiry is read-time, never stored)
--   state 1 charged: reserves `charge + fee` until batch `batch_seq` lands
--   state 2 settled: `SyncSettled(batch_seq)` indexed; reserves nothing
--   state 3 written off: every signature of the owner had expired before batch
--           `batch_seq` was proposed, so it is never debited; reserves nothing
--
-- `usage` is what was billed, clamped to the hold: `prompt_tok`, `cached_tok`,
-- `completion_tok`, and `rate_in_cached` as an atomic decimal string.
-- Every row keeps its caller's `SyncCall`: `cap` (atomic), `expiry` (unix
-- seconds), `nonce` and the 65-byte `sig`, plus `key_sig`, the wallet's
-- 65-byte `SyncKey` signature, when a session key signed the call. They are
-- the proof the keeper hands `proposeSync`. `(owner, nonce)` holds once, so a
-- payment pays for one call.
CREATE TABLE IF NOT EXISTS sync_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner BYTEA NOT NULL CHECK (octet_length(owner) = 20),
  provider_id BIGINT NOT NULL,
  model_id BIGINT NOT NULL,
  rate_in NUMERIC NOT NULL, rate_out NUMERIC NOT NULL,
  units_in BIGINT NOT NULL, units_out BIGINT NOT NULL,
  lock NUMERIC NOT NULL,
  state SMALLINT NOT NULL DEFAULT 0 CHECK (state BETWEEN 0 AND 3),
  charge NUMERIC, fee NUMERIC,
  usage JSONB,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  batch_seq BIGINT,
  nonce BYTEA NOT NULL CHECK (octet_length(nonce) = 32),
  cap NUMERIC NOT NULL,
  expiry BIGINT NOT NULL,
  sig BYTEA NOT NULL CHECK (octet_length(sig) = 65),
  key_sig BYTEA CHECK (octet_length(key_sig) = 65)
);
-- The reservation, per owner; the client read, newest first.
CREATE INDEX IF NOT EXISTS sync_holds_owner ON sync_holds (owner, created_at);
-- The settlement keeper: charged rows not yet in a landed batch.
CREATE INDEX IF NOT EXISTS sync_holds_unsettled ON sync_holds (batch_seq) WHERE state = 1;
-- A call's nonce, once per owner.
CREATE UNIQUE INDEX IF NOT EXISTS sync_holds_nonce ON sync_holds (owner, nonce);
-- The keeper's proofs: each owner's latest-expiry signature.
CREATE INDEX IF NOT EXISTS sync_holds_proofs ON sync_holds (owner, expiry DESC);
ALTER TABLE sync_holds ENABLE ROW LEVEL SECURITY;
