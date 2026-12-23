---
name: verify-daemon-state
description: "Property-based verification for packages/daemon work-order state transitions, split coordination and rollback, reconciler convergence, and WorkerSlots concurrency caps. Run when changing work-order-state.ts, work-order-transitions.ts, work-order-split.ts, work-order-actions.ts, plugin-acp-triage.ts, reconciler.ts, worker-slots.ts, or plugin-acp-worker.ts."
---

# Verify daemon state, split coordination, reconciler, and slots

Run `verify.ts` to test the real SQLite-backed daemon modules with generated command sequences and shrinking via `fast-check@3.23.2`.

## Coverage

- Covered modules:
	- `packages/daemon/src/work-order-state.ts`: `canCloudStatusOverwriteLocal`, `applyReportedStatus`, `readWorkOrderCycleHistory`
	- `packages/daemon/src/work-order-transitions.ts`: `claimWorkOrderExecution`, `transitionWorkOrder`, `syncParentFromChild`
	- `packages/daemon/src/work-order-split-schedule.ts`: `evaluateSplitSchedule`
	- `packages/daemon/src/work-order-split.ts`: `normalizeScopePath`, `parseSplitProposal`, `proposeSplit`, `applySplit`, `rollbackSplit`, `validateSplitPlanForStore`
	- `packages/daemon/src/work-order-actions.ts`: `splitWorkOrderAction`, `triggerWorkOrderAcpWorker`, `attachWorkOrderRex`
	- `packages/daemon/src/plugin-acp-triage.ts`: `routeSplitParentReply`
	- `packages/daemon/src/runner.ts`: `resumeQueuedWorkOrder`
	- `packages/daemon/src/reconciler.ts`: `reconcileCloudClosedStatus`, `reconcileOrphanedWorkers`, `reconcileRexWorkOrders`
	- `packages/daemon/src/worker-slots.ts` and `packages/daemon/src/plugin-acp-worker.ts`: `WorkerSlots`, `AcpWorkerManager`
	- `packages/daemon/src/store.ts` and `packages/daemon/src/operator-notes.ts`: `findActiveByTitle`, `OperatorNotesRepo.hasAny`

Compare the covered modules with the base revision of your change. For a source snapshot without history, run the full check. Record the tested revision, seed and result with the change.

## Run the check

```bash
bun run verify:state
```

CI runs the same command. The properties live in `packages/daemon/test/properties/`. `daemon-action-contract.test.ts` separately checks that published actions get the answer the order advertised.

Flags:

- `--repo <dir>` runs against an isolated git worktree instead of the current checkout. When `shipboxd` runs from the main checkout, create a detached worktree and symlink `node_modules` and `packages/daemon/node_modules` into it before you run mutation checks.
- `--only <suite1,suite2>` runs selected suites.
- `--runs <n>` sets the trial count per property (default `250`).
- `--seed <int>` replays a seed (default `20261219`).
- `--list` prints the suite names.

## Suites and invariants

- `transition-boundaries`: Every failure event and target status either parks the order correctly or leaves its record and events unchanged.
- `single-order-ownership-and-ledger`: An open `activeRunId` matches `executionEpoch` on a single open `WorkOrderRun`. Retired epochs fail with `ExecutionOwnershipError` without mutating state. `workerCostCny` equals the sum of run costs. `readWorkOrderCycleHistory` isolates prior-cycle deliveries across `reopen` even at identical timestamps. `reconcileCloudClosedStatus` is idempotent and honors pending `cloud_outbox` rows and `canCloudStatusOverwriteLocal`.
- `worker-slots-and-manager-caps`: Global and per-app worker caps hold across `acquire`, double `release`, `abort`, and policy `configure` (`1..10`). A queued waiter whose execution is closed in SQLite never spawns and never starves later waiters in `AcpWorkerManager`. Draining leaves zero leaked slots.
- `split-dispatch-order-and-deps`: Forward-dependent children remain `queued` while an upstream child awaits review or clarification. Sequential splits stop dispatching later children when an earlier child pauses or fails.
- `split-questions-replies-and-dag-resume`: Sequential parents expose `clarification_ready` question drafts when an active child enters `needs_info`. Reverse-ordered sequential DAGs remain resumable by `reconcileOrphanedWorkers`. Manual-dispatch splits do not strand parents in `coordinating` with zero workers after a reporter reply.
- `split-rollback-and-rex-parent-sync`: Pending reporter replies block `rollbackSplit`. `attachWorkOrderRex` on a parked child updates the parent back to `coordinating`.
- `split-proposal-parser-and-paths`: `parseSplitProposal` throws only `SplitError` on arbitrary inputs and round-trips with a stable `planHash`. `normalizeScopePath` returns an idempotent relative POSIX path without `..`.
- `split-store-title-case-dedupe`: `proposeSplit` rejects active duplicate titles case-insensitively.
- `rex-reconciler-reopen-window`: `reconcileRexWorkOrders` never re-closes a reopened Rex order from a git merge commit that predates `lastReopenedAt`, including reopens within the same integer second (`+1..+999ms`).

## Interpret a failure

1. Do not weaken an invariant or filter out a valid input to get a green exit code.
2. Replay the shrunk counterexample against the public entrypoint (`splitWorkOrderAction`, `attachWorkOrderRex`, `createAcpTriagePlugin`, `AcpWorkerManager`, or `DaemonReconciler`). If the public entrypoint cannot reach that state, fix the generator precondition so it drives only reachable states.
3. Update the property only when the intended behavior changes. Bounded sequences cannot prove the absence of cross-process races in sidecars or file locks.
