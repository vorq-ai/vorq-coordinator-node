-- A model's limits, served on `/v1/models` and `/v1/sync/models`. NOT derived
-- from chain: an operator sets them by hand, and the reducer's insert names
-- neither column. `NULL` until set. `models` is rebuilt from the chain, so a
-- rebuild drops them with it and the operator sets them again.
ALTER TABLE models ADD COLUMN IF NOT EXISTS context_length BIGINT CHECK (context_length > 0);
ALTER TABLE models ADD COLUMN IF NOT EXISTS max_output_tokens BIGINT CHECK (max_output_tokens > 0);
ALTER TABLE models ADD COLUMN IF NOT EXISTS input_modalities TEXT[];
ALTER TABLE models ADD COLUMN IF NOT EXISTS supported_parameters TEXT[];
