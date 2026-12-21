---
title: Matching and leases
description: How quotes name candidate providers, and how job leases spread open jobs across polling providers.
---

Matching on VORQ is advisory. The chain decides every claim; the coordinator only helps clients and providers find each other faster.

## Presence

A provider polls [`POST /evm/poll`](../reference/provider-api.md#post-evmpoll) signed in with its operator key, naming every model it serves. Each poll records that the provider is live for each model `M` with that entry's `free` slots `N`. A provider counts as live for `MATCH_LIVENESS_MS` (default 15 seconds) after its last poll.

## Candidates on a quote

A `402` quote lists up to `MATCH_CANDIDATES` (default 3) providers that:

- are listed, live for the order's model, and allowed to serve it;
- have a free slot after counting the jobs they currently lease;
- have published an ask for the order's model at exactly the order's `sla_secs`, with `rate_in` and `rate_out` at or below the order's.;
- have a `box_key` set, so the client can seal to them;
- for a designated order, are the designated provider.

They are ordered by what the order would cost at their ask, cheapest first. Among equally priced providers, the one picked least recently comes first, and each open-bid quote marks its first candidate as picked, so successive quotes rotate across them.

The client seals to the first candidate and sets `designated` to its id. An empty list means no live provider currently matches; the order can still be submitted as an open bid.

## Held orders

Every submitted order is held: the coordinator stores it with its order signature, answers `202`, and lists it as an open job, but sends no transaction.

A held order goes on chain inside the claim of the provider that takes it: `claim` carries the signed order, so the order is recorded and claimed in one transaction. Until then it costs no gas, locks nothing, and can be cancelled by its owner. It expires at its `expires_at` like any open job. While a provider's claim of it is being relayed, it holds the order's lease and the owner's cancel is refused `order_leased`.

A claim is refused `GasFeeChanged` when the order was quoted at a gas fee other than the live one, and `InsufficientDeposit` when the owner's balance, less the locks of its other claims in flight, does not cover the order.

When the owner requests its withdrawal, no claim can lock its balance (`OwnerExiting`). The next provider poll cancels that owner's held orders instead of leasing them, and they read `cancelled`.

## The market probe

A client asks for the market before it signs: `POST /v1/jobs` with the model, by exactly one of `model` (its name) and `model_id`, the order's `sla_secs`, `units_in`, `units_out` and optional `designated`, and **no rates and no signature**. Optional `max_rate_in` and `max_rate_out` are ceilings: an ask above one is left out, and a side with no ceiling is unbounded. The answer is `402` with `model_id`, the id the order signs, and `candidates`: every live ask within the ceilings that meets the other conditions above, ranked the same way, with no quote. An unpinned probe advances the rotation like an open-bid quote does.

The client then signs the first candidate's `rate_in` and `rate_out` with `designated` set to that provider, and continues with the normal quote.

## Leases

When a provider polls, the coordinator gives it a **lease** on up to each model's `free` open jobs of that model, counting leases it already holds on it, and on at most the poll's top-level `free` new jobs across all models. Models are served in the order the poll names them. It picks the oldest jobs that match the model's floors and that the provider may claim (open bids, or jobs designated to it), skipping jobs another provider holds. A lease lasts `MATCH_LEASE_MS` (default 20 seconds); the poll returns only the jobs the provider holds.

While a lease lasts, other pollers do not receive that job, so providers polling the same model do not all race for the same jobs. A lease does not reserve anything on chain: any provider can still claim any job it may claim, and the first valid claim wins.

A `free` of 0 records presence without taking new leases.

## The batch plan

A batch is planned before any line is sealed: [`POST /v1/batches`](../reference/client-api.md#post-v1batches) with no `input_file_id`, the batch window, and per entry a model, the line count, the summed units, optional `max_rate_in` / `max_rate_out` ceilings and an optional `providers` list. The coordinator answers how many lines each provider within the ceilings takes, at its ask.

An entry with `providers` set plans onto those providers alone, under the same checks and in the same order, and gets fewer lines or none when they cannot take them; its lines never go to a provider outside the list. Without it, the entry draws on the whole market.

The budget is the network's own limit. A provider may hold at most its on-chain capacity (reputation times the lesser of what it requested and its ceiling) in claimed jobs, so its share of a plan is that capacity less its claimed jobs and the open orders already designated to it. Single orders and batches draw on the same pool. Providers are filled cheapest first for the entry's unit mix; equal prices take turns. An entry's allocation sums to fewer lines than it asked for when the network cannot take them all within its ceilings.
