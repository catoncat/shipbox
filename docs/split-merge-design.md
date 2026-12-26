# Split and merge work-order design

## Goal

Default to one work order per independently acceptable delivery. Merge or link duplicates instead of creating parallel orders. Split only when two or more delivery units truly need separate contexts, worktrees, verification, and release boundaries.

The cost model is explicit. Every child order pays a fixed worker/worktree/check/release cost plus possible sibling merge-conflict cost, and competes for the configured global worker pool. One feedback becoming twenty records is a design failure, not thorough planning.

## Data model

`work_orders` carries the relationship directly:

- `parent_id` and `child_seq` define one level of child orders. Grandchildren are rejected by application checks and SQLite triggers.
- `split_mode` is `sequential` or `parallel`.
- `split_plan_json` stores the structured proposal, `planHash`, applied key, and applied mapping.
- `split_dedupe_key` and `scope_paths_json` support duplicate detection and overlap checks. Schema upgrade prefixes only colliding active legacy keys before creating the global unique active-key index, so old parent-local keys do not block startup.
- `coordinating` is a distinct parent status. A coordinating parent has no `active_run_id`; DB triggers reject an active or child order in that status.

Children are silent by construction. They have no primary thread, no `work_order_threads` rows, and DB triggers reject child rows in `cloud_outbox` and child thread links. Child closure updates local state and parent convergence only.

## Split and merge rules

Structural validation runs at parse time and store validation runs before proposal/apply:

- By default, at most 12 proposal items, 3 `spawn_ticket` children, and 2 aggregated `route_to_backlog` requirements.
- One child with no other routing is rejected as a trivial split.
- Every `spawn_ticket` requires `acceptance`, non-empty normalized `scopePaths`, and `mergeRejectionReason`.
- `scopePaths` overlaps are rejected unless `dependsOn` establishes an acyclic order between the two children. Cycles and unknown dependencies are rejected.
- `parallel` mode is rejected when any child has dependencies.
- `spawn_ticket` and `route_to_backlog` reject duplicate `dedupeKey` and case-insensitive duplicate active titles across the store. Duplicate work must use `link_existing` or be merged.
- `link_existing` validates a live top-level target order and records the mapping instead of creating a new order.
- `drop` records audit only.

`planHash` binds approval to the exact normalized proposal. Applying a stored proposal requires `expectedPlanHash`; apply rejects a mismatched hash, stale stored hash, or inline items that differ from the stored proposal. Validation runs side-effect-free before any active parent worker is cancelled and again inside the immediate apply transaction. Replaying the same idempotency key returns the original result only when request content, execution mode, and dispatch preference match; different content or key returns `already_applied`. Replay works after later parent state changes, while legacy version-1 applied plans remain replayable and rollbackable.

## Lifecycle

1. A worker may return `split_proposal` with zero code changes. The parent parks in `needs_human` with the structured plan.
2. The published `split` action, or [automatic recovery](auto-recovery.md) when it is on, calls `apply`: parent enters `coordinating`, children enter `queued`, requirements enter `collected`, links remain attached to existing orders.
3. Parent convergence is derived from children in the same transition path: active children keep/restore `coordinating`; any blocked child moves the parent to `needs_human`; all children terminal (`shipped` or `dropped`) moves the parent to `ready_review`. When every child is `deployed`, no owner note is pending and `allowAutoShip` is on, the reconciler then closes the parent and sends the children's results to the reporter. With a dropped or undeployed child, or with `allowAutoShip` off, a person closes it.
4. Manual control freezes parent convergence. Reconciler never reclaims `coordinating` parents; for auto-dispatch splits it resumes unstarted queued children after a crash, respecting dependencies and available worker slots.
5. A parent with unfinished children cannot be terminalized directly. Manual closure and cloud closure are rejected until children finish or are dropped.
6. `rollback` never cancels work first. It rejects when any child has runs, a worktree, operator notes, historical shipped/reopened events, or delivery evidence (including pushed but undeployed), or when a split-created requirement has started processing or has notes. All eligibility checks and deletions run inside one immediate transaction. Only unstarted children and untouched generated requirements are deleted; parent returns to `ready_review`.
7. Split parents cannot be converted into requirements while children exist, and children cannot be reopened after their parent has closed. Terminal reply routes check open children before invoking any cloud callback.

## Dispatch and isolation

`splitWorkOrderAction` refuses direct dispatch of a split parent, validates the complete plan/hash/store/mode eligibility before cancelling an active parent worker, revalidates after cancellation, and runs children with a bounded pool. Sequential mode runs one child at a time and respects `dependsOn`; a dependent child is parked if a prerequisite is not shipped. Parallel children share the configured worker pool. Child workers receive their scope paths and are told not to reply to the reporter or modify cloud status. Dispatch failure parks the child with an explicit error so the parent surfaces it instead of staying coordinating forever.

## Worker prompt and protocol

Workers default to implementing the request in the current work order. `split_proposal` is only for genuinely independent delivery units and carries the same fields validated by `parseSplitProposal`. Store-level duplicate checks, plan hashing, and clean-worktree checks also apply before a worker proposal is stored. Prompts include nearby open work orders and collected requirements ranked by title overlap so the worker can choose `link_existing` or avoid duplicates.

## API, CLI, MCP and console

- `POST /api/work-orders/:id/split/propose`
- `POST /api/work-orders/:id/split/apply` with optional `expectedPlanHash`
- `POST /api/work-orders/:id/split/rollback`
- `shipbox split <id> --propose <file|-> | --plan <file|-> [--apply] [--plan-hash <hash>] | --rollback`
- MCP `order_split` saves and applies a plan in one call. `order_act` runs the published `split` and `unsplit` actions.
- The web console shows a waiting plan with its parts, order and paths, and offers the same two actions. It can also ask the agent for a plan.

The published actions use the validation of `apply` and `rollback`, so a client sees the reason before it asks. A later run that does not propose a split replaces a plan nobody applied.

## Scheduling and clarification

Configure `splitLimits` in the daemon policy. The hard limits are five children, three backlog entries and twenty total items. See [validation](../packages/daemon/src/work-order-split.ts) and [scheduling](../packages/daemon/src/work-order-split-schedule.ts).

A child needing clarification saves a pending question and releases its slot. Once siblings are idle the parent collects questions into an outbound draft for human review. The parent owns the reporter conversation. Replies can return waiting children to the queue.
