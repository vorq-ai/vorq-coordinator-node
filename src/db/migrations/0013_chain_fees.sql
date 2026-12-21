-- `JobRegistry.feeBps` as its latest `FeesChanged` set it: one row, pinned
-- like `cursor`'s (BIGINT `id`: `cursor.id` stays the one INT column). A pure
-- function of the chain, written by the reducer, so a rebuild drops it and the
-- replay from the deploy block refills it from the constructor's event. Read by
-- `GET /v1/sync/models` only; every door that charges reads the fee from the chain.
CREATE TABLE IF NOT EXISTS chain_fees (
  id BIGINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  fee_bps BIGINT NOT NULL
);
ALTER TABLE chain_fees ENABLE ROW LEVEL SECURITY;
