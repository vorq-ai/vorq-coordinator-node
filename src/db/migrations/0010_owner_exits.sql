-- Owners leaving the registry: `JobRegistry.exitAt`, projected. A row is
-- written by `WithdrawRequested` and removed by `Withdrawn`, so an owner has a
-- row exactly while its exit is pending on chain. A pure function of the chain
-- (DROPPABLE in src/db/db.ts): a rebuild replays it from the deploy block.
-- Read by the withdraw keeper (src/keepers/withdrawals.ts) and the provider poll,
-- which ends an exiting owner's held orders instead of leasing them.
CREATE TABLE IF NOT EXISTS owner_exits (
  owner BYTEA PRIMARY KEY CHECK (octet_length(owner) = 20),
  exit_at BIGINT NOT NULL
);
ALTER TABLE owner_exits ENABLE ROW LEVEL SECURITY;
