# Shipbox architecture roadmap

A developer should be able to build a second local console from public interfaces alone. The same action should have the same preconditions, effects, retry behavior and error codes in every client that offers it. A client can support a smaller action set. Keep the Bun workspace, local SQLite storage, opt-in automation and existing MIT and AGPL package boundaries.

## Starting point

The review used public revision `74bf01f`. These observations describe that revision. See the delivery record below for subsequent changes.

- Feedback has five conversation states. A local work order has twelve execution states. Both have a purpose. A closed work order can mean a reply, manual closure, a merge, or a verified deployment. Use the recorded resolution and delivery evidence to distinguish these outcomes.
- Keep the [atomic transition writer](../packages/daemon/src/work-order-transitions.ts), execution ownership, per-run charges, event history and the outbox. Eligibility rules also appear in HTTP handlers, scheduling, recovery and UI code. Changing one of those copies can leave another entry point behind.
- CLI and MCP share an inbox client. Daemon commands can run through HTTP or in-process. A retried reply with the same action key produced one message at the inbox. The CLI and MCP lacked the key and the manual daemon route dropped it. Two submissions through each produced two messages in an isolated inbox.
- A normal work order with no plan or children accepted `coordinating` via the status API. The worker then refused to claim it and the operator could no longer defer it. The documented `bucket=done` returned all three sample orders. Only `archived` returned the closed one.
- The server, CLI and daemon do not require a console at runtime. The macOS menu bar console of that revision (26 TypeScript files, about 8,450 lines) imports daemon internals and interprets worker text to choose actions. A read-only list is easy to build. A second full console would have to reconstruct these decisions.
- In the daemon, 30 of 98 source files formed one mutually reachable group of runtime imports and re-exports after removing type-only imports. One path from configuration to review, worktrees and terminal sessions led back to configuration through a single default constant.

## Work and acceptance criteria

| Stage | Outcome | How to check it |
| --- | --- | --- |
| P0 · Repair observed failures | A retry can identify the same reply across supported entry points. A standalone order cannot become a coordinating parent. Inbox filters agree with the reference. | Replay one action twice and two distinct actions with identical text. Try the invalid transition against real SQLite. Compare returned order IDs for documented and unknown buckets. |
| P1 · Centralize decisions | Split prerequisites, execution ownership and action eligibility have one owner. Operations produce lifecycle states. | Exercise valid splits, dependency waits, recovery and stale workers. A rejected operation leaves its order and history intact. |
| P2 · Align entry points | CLI, MCP, daemon HTTP and automatic work reuse the relevant operations and wire semantics. | Drive the same operation from more than one entry point. Compare results, refusals and retry effects. Keep intentional differences in exposed capabilities explicit. |
| P3 · Publish the client contract | Document typed queries, actions, blocking reasons and event or progress updates. The official console uses the same public interface as third parties. | Build the console without private daemon imports. Compare its actions with the server's decision. Recheck permissions and live state when executing. |
| P4 · Simplify and demonstrate | Break dependency cycles, update guides and Skills, and provide a small independent console. | Repeat the import analysis. Run a second client against a disposable instance using public interfaces only, including a state change and readback. |

## Working practice

Start with a concrete loss or an actual caller. Remove duplicate decisions before adding checks. Keep new tests sparse and focused on complex domain behavior or external interfaces. Reuse the [generated daemon checks](../.agents/skills/verify-daemon-state/SKILL.md) for sequences such as takeover, delayed completion and split recovery. Enumerating a finite model establishes a claim only within that model. Record the inputs and limits of each check.

Use an isolated checkout, temporary home, synthetic threads and disposable storage. A successful source build does not establish that a running installation was upgraded. Record published changes, runtime rollout and operator acceptance separately. Keep private installations and credentials out of examples and test traffic.

## Recovering a shared release

The changes below address a [push that succeeded before a runtime update failed](auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails). The [single release command](https://github.com/catoncat/shipbox/commit/3a42bda063da36a4ab8db88712ddcd7b128f4d22) catches missed updates across the inbox, widget and daemon. Keep that entry point and the existing [worker responsibilities](architecture.md#who-owns-delivery). The [source installation procedure](source-release.md) covers migration and verification.

1. **Identify the failed operation.** Have the project release command report the phase, target and revision on failure. Keep the full output. In the daemon, combine that evidence with the recorded push and target probe. A failed runtime sync after a confirmed push should leave a shared deployment fault. Skip worker repair and rebuild for that fault. Preserve the existing path for a rejected push or a conflict on the order branch. Git wording alone cannot pick the recovery.
2. **Separate the running installation.** Use a dedicated checkout. Before pushing, confirm that the service, the CLI used by [new workers](../packages/daemon/src/worker-sidecar.ts) and the release script agree on its location. Stage the verified revision away from the running files. Migrate an idle installation. On later releases preserve detached workers so the worker releasing Shipbox can finish. Have the running daemon report its startup revision. Verify that revision, event connection and worker ownership after restart. Keep the previous installation for rollback if activation fails. Protect local repairs awaiting publication even in a dedicated checkout.
3. **Coordinate releases at the target.** Keep the repository lock for merging. Make manual and automatic releases to the same destination share a lock there. Under that lock, read the current release again. Advance only to an authorized, verified revision. If a newer release already carries the change, skip the write. Respect pinned targets, including daemon-only releases. Stop on unknown state, an intentional rollback or conflicting history. Record the result for each target separately.
4. **Recover once and verify each order.** Group failures by destination, phase and cause. Reuse [fault grouping](../packages/daemon/src/recovery-faults.ts) and [delivery history](../packages/daemon/src/ship-recovery.ts). Check the observed revision with [liveRevisionMatch](../packages/daemon/src/worktree.ts) and the evidence required for that order. Use the same rules for a direct delivery and an order included in a later one. An overwritten change needs fresh evidence. Recheck ownership and pending instructions before closing. For a `needs_human` order, require recorded evidence that this fault was the sole blocker. Keep genuine questions, manual control and cancellations intact. Apply the existing limits on automation and retries.

### Branch previews

The daemon reads the [owner's destination](hooks-and-runners.md#ask-for-a-branch-preview) from the order before merging, including on retries and manual actions. It verifies the remote branch and stores the candidate, branch and commit link in the preview receipt. A later owner instruction can allow delivery to main. This leaves existing shared history intact.

### Acceptance checks

To reproduce the old failure on the revision before the migration, use a disposable bare origin and two clones at the same commit. Make one private commit in the runtime clone and a different commit in the publishing clone. With only test services configured, run the existing `scripts/ship.ts --daemon-only` from the publishing clone, passing the runtime clone as the checkout. Confirm that the push succeeds, the pull refuses to fast-forward and the private commit stays in place.

Run [the isolated migration and rollback check](../scripts/verify-source-release.ts) on macOS. Separate the runtime from the developer's checkout. Keep the private commit in the latter. Publish two orders, interrupt the first release after the push and let the second finish first.

- The developer's branch, files and unpublished commit stay intact. No worker runs again to repair the destination. A late retry cannot roll back the second release. One verified release can satisfy both orders, each with its own evidence.
- Repeat with a revert, an overlapping replacement, an unread instruction, a takeover and an unreadable target. Each blocks automatic success for the affected order. Check that a failed restart restores the prior service and queued orders retain an owner.
- Request only a remote preview. Verify the linked commit. Main and all running targets stay unchanged, even with automatic shipping enabled or a retry after interruption.

## Delivery record

Update this section as work lands. Keep open acceptance criteria visible.

- `shipbox cost ledger --json` reads cumulative development, triage and error desk charges by application. Release notes and product visibility settings have no effect on these balances. Missing charge counts include failed attempts and do not imply a payable amount.
- `cost project` and MCP `dev_cost_summary` measure transcript usage, which can overlap the daemon ledger. Never add these reports together. Project reports use execution windows and the working directory of each Codex turn. For independently verified work in a shared checkout, set `projectWindows` in the local global config to an array of `{ "sessionId": "full-session-id", "project": "app-id", "sinceIso": "2026-01-01T10:00:00Z", "untilIso": "2026-01-01T10:30:00Z" }` entries. Bounds include both endpoints. Keep shared work under its own project. Overlapping assignments to different projects fail the report. `cost conv` still shows the original conversation.
- P0 done. Replies accept an `Idempotency-Key` through the CLI, MCP and daemon. A standalone order cannot become `coordinating`. Unknown buckets return `400`.
- P1 done for splits, reopening and [action eligibility](../packages/daemon/src/work-order-eligibility.ts). `bun run verify:state` checks bounded generated sequences in CI. It does not cover races between processes.
- P2 done for daemon HTTP, the CLI commands that call it, and shipping. Automatic split scheduling keeps one stricter rule: it also waits for earlier reviews and questions. Without a running daemon, the CLI calls the same operations in-process.
- The CLI and MCP run every published action through [one client](../packages/cli/src/daemon-client.ts) that reads the daemon's action list. The owner decided that an agent can ship and close without a separate confirmation. The daemon's own rules still apply. An agent can also split orders, change settings, and review findings and errors, as the web console can.
- P3 done for actions, blocking reasons and issues. A [contract test](../packages/daemon/test/daemon-action-contract.test.ts) sends each published action and compares the answer. It stubs the worker, terminal and delivery operations behind the handlers and skips `follow_up`. Lint rejects private daemon imports from consoles. Progress is available by polling only.
- P4 done for daemon import cycles, which lint now rejects, and the [example console](../integrations/example-console/src/index.ts). It ran against a disposable inbox and daemon, including a retried reply, status changes and readback.
- The [web console](../integrations/web-console/README.md) is the only full client since the owner dropped the macOS menu bar console. It uses the public contract only and gave that contract two facts it lacked: the pipeline stage of an order and its unread notes. It ran against a disposable inbox and daemon with a stand-in agent, including a joint resume, an answered requirement, setting changes and a lost connection. Open: a real agent, and access from a phone.
- [Automatic checks](auto-check.md) decide whether findings, captured errors and parked orders are real before a worker starts. They are off by default. The console shows and switches them. A stand-in agent went through each outcome: started and delivered, closed with evidence, handed to requirements. Open: a real agent.
- Handoff windows have one [contract](../packages/daemon/src/handoff-window.ts), and Rex is its first implementation. A [test](../packages/daemon/test/daemon-handoff-host.test.ts) runs a takeover, a requirement talk and self-heal in a program that is not Rex. Without Rex, a takeover gives the person [a command for their own terminal](../packages/daemon/src/handoff-terminal.ts). It ran against a disposable inbox and daemon with a stand-in agent: a failed run, a takeover, a commit by hand, a handback and a merge. Open: a setting that selects another host, and access to it from worker processes.

## Optional reporter inquiries

A researcher can ask one signed reporter a separate question through the [admin API](api-reference.md). A host can choose an active employee by stable ID and sign a short-lived delivery address, even before the employee’s first feedback. The inbox checks the app, ID and name. This address cannot log in or answer. The signed widget receives the question and accepts one answer. The caller keeps the inquiry ID to resume its own research. The original feedback and automatic development queue are unchanged.

An optional [project research hook](../packages/daemon/src/project-research.ts) supplies private, project-scoped evidence at triage, requirement digest and investigation, intake check, discussion and worker startup. A local provider can index the same evidence for many orders. Triage and requirement analysis can suggest a reusable question through `suggestResearch`. This records a private lead only. Sending a message remains a separate decision. A missing hook, error or timeout leaves intake routing unchanged. Pending research has no lease on a worker. Each new prompt reads the current evidence independently.

A signed host can use the widget's `getPendingInquiries()` and `markInquiriesRead()` to display the recipient's questions with its own notifications. A read receipt does not count as an answer. The inbox supplies `isInquiry` only for the recipient of an actual inquiry.

## Page trials

The existing widget retains the URL of each mark. A product may include a page key, version, state and scene in its feedback context. The widget keeps those labels from the first mark even if the user switches pages before sending. A URL never sets permissions or selects an intake policy. Sharing, replies and incident handling follow the existing workflow. An ordinary trial design suggestion needs review before work starts.

## From a report to the code

The widget records a short `tab` identifier with the page route and omits other query parameters. A [local app binding](hooks-and-runners.md#optional-worktree-index) lets a worker ask its own checkout for code, tests and references to that app's customer workspace. The [boundary test](../packages/daemon/test/agent-find.test.ts) uses two app IDs in one checkout and a disposable index command. The index supplies reading suggestions. It cannot decide a requirement, establish an installed version or certify a test result.

Triage, requirement digests, research, checks and discussions ask the bound product for customer case locations and optional inquiry status. Workers also resolve code in their order branch. Lookup includes the local order ID and the worker's verified linked reports. A [resumed session](../packages/daemon/test/order-customer.test.ts) gets changed case locations and a reminder to recheck changed or missing inquiry matches even when the customer Git revision stays the same. Neither route inherits hooks or automatically appends feedback to a shared terminal.

The [shared product binding](hooks-and-runners.md#several-customer-workspaces-for-one-product) ties each worker to a product checkout and one customer repository. Each local order pairs its product and customer worktrees through handoff. The [binding test](../packages/daemon/test/customer-binding.test.ts) checks both linked feedback threads and the customer module references. The [delivery test](../packages/daemon/test/customer-delivery.test.ts) checks that a customer module can ship against the installed product, a test edit can land without deployment and a rollback keeps both Git histories intact. The [repository acceptance script](../scripts/verify-customer-bindings.ts) checks real repositories with disposable worktrees and no live inbox.

[Automatic customer delivery](../packages/daemon/test/customer-auto-delivery.test.ts) follows the app switch or its global default only with the app's own adoption command and version probe. The same order execution owns both checkouts through review, verification, locked publication and receipt matching. New work starts from the updated main branches. A missing receipt permits a version check only.

[Batch delivery](../packages/daemon/test/customer-batch.test.ts) lets the console select reviewed orders for one customer. Shipbox stages the selected revisions in two temporary checkouts, verifies the combination once and asks the customer driver for one release. Each order keeps its own feedback, reviewed commits and delivery history. A probe confirms the installed pair before the orders close together. Retrying an interrupted batch checks its receipt. A shared release cannot be rolled back from an individual order.

A paired [index lookup](hooks-and-runners.md#several-customer-workspaces-for-one-product) carries the original feedback ID separately from the query. The same reference follows the worker when it checks for later changes in the customer repository. When customer main advances, the worker checks inquiry matches there and reads the verified commit without moving its own branch.

### Stage choices and handback

Open **Tools and models** (`#/models`) from the main navigation. Choose a default tool and assign individual stages to other tools and models. Preview a saved preset, adjust any rows, then apply the choices together. Save a preset under another name to keep both versions. Changing a preset alone leaves the active configuration in place.

The [policy API](api-reference.md#tools-and-models) stores named presets separately for all projects and for each project. Applying the [edited choices](../integrations/web-console/src/model-presets.ts) updates `dispatch`. A project can clear one stage to follow the global choice again. Catalogs show where the names came from. Check the native login and quota separately.

[Worker planning](../packages/daemon/src/model-plan.ts) checks an explicit tool choice, the previous worker on handback, the selected stage and the project default in that order. In the order details, choose **Switch tool or model** for a single start or handback. The [selection](../integrations/web-console/src/run-with.tsx) leaves both the project settings and saved presets alone.

The order owns the worktree. Each [worker run](../packages/daemon/src/run-repo.ts) can record its transport, input digest, product and customer working directories, requested and selected model, permission mode, account reference when available, and how it started. [History](../packages/daemon/src/work-order-discussions.ts) includes full delivered operator notes in order, with pending instructions separate. Record decisions made privately in a terminal on the order before changing tools. A different tool starts a new conversation. A remote tool cannot take over local edits or unpushed commits. [Handoff tests](../packages/daemon/test/daemon-runner-and-hooks.test.ts) use protocol doubles and a disposable Git worktree.

#### Returning to a conversation

On handback, [the worker](../packages/daemon/src/acp-worker-session.ts) selects [changes since confirmed delivery](../packages/daemon/src/worker-handback.ts) for an eligible Codex, Pi, AGY, Claude or local Amp session. Shipbox keeps counts, identifiers and content digests in the run record. The original conversation stays with its tool. Changes include new instructions, owner discussions, corrected or appended feedback and new evidence. A run or takeover request typed by the owner stays on the order. The worker gets a short reminder of safety and output rules. The model provider can still count earlier tokens when it resumes a thread.

Switching tools or explicitly starting another session sends the full order packet. Older runs without a delivery record need one full input. A definite missing session before any action allows one fresh start. Ambiguous failures, account conflicts and locks stop the attempt. Amp can return the same error for a missing thread and denied access. In that case, check the login before choosing a fresh start.

A worker sees related order IDs from the existing [context search](../packages/daemon/src/work-order-context.ts). For private questions and follow-ups, `shipbox daemon work-orders --app APP --id ORDER --owner-history` and MCP `order_get` with `appId` and `ownerHistoryOnly: true` read the same [local timeline](../packages/daemon/src/work-order-discussions.ts). The operator can correct an earlier note or ask another question. Neither the first reply nor a delivery receipt establishes approval for a new order. Reporter messages stay in `feedback_get`.

A new worker gets the prior tool, run number and a short session reference when the preceding conversation is identifiable. From the active order checkout, use `shipbox daemon previous` only if the order leaves an open question. Follow the returned `more` command for earlier messages. The [lookup](../packages/daemon/src/previous-conversation.ts) checks the current owner, order, paired worktrees and previous session. It accepts no order, session or file selector. The [reader](../packages/daemon/src/previous-messages.ts) returns at most six visible messages per page and 1,800 characters per message. It skips tool events, reasoning, system prompts and the automatic order packet. The snippets are private evidence. Verify any decision against the order. The receiving tool can save the command output in its own history.

Local reads are bounded to 8 MiB per page. A large event can leave an empty page with an earlier cursor. Deleted, compressed, relocated or inaccessible records can be unavailable. Amp uses its authenticated `threads export` command on demand, which can contact the Amp service. No transcript index or background copying is required.

#### Local Amp

The `amp` runner uses `amp --executor local` in the order's worktree and records the native `T-` thread ID for continuation. A real Amp CLI read files through the read-only MCP tools and wrote a change in a separate worker run. Local execution still uses the Amp service. The existing `amp-orb` runner works on a remote branch and cannot take over a local worktree.

#### Optional Codex worker transport

Codex workers use the CLI by default. To use the [Codex ACP adapter](../packages/daemon/src/codex-acp.ts), set `SHIPBOX_CODEX_ACP_BIN` on the daemon host to the absolute path of a trusted adapter executable or JavaScript entry point. JavaScript requires Node on PATH. The adapter runs `SHIPBOX_CODEX_BIN` or the local `codex`. Sign in using the native tool. A trusted host can pin a named Codex permission profile for development with `SHIPBOX_CODEX_PERMISSION_PROFILE`. Review uses read-only mode. This option does not change how intake commands run. To revert, drain workers, unset the adapter variable and restart the daemon on a consistent revision.

During an active turn the [note pump](../packages/daemon/src/operator-note-pump.ts) requires both an injected response and an applied event for the same session and steering ID. An idle turn leaves notes for the next round. Unconfirmed delivery needs reconciliation before repeating the action. To record a decision without starting a worker, post the note with `dispatch: false` to `/api/work-orders/:id/notes`.

[Manual takeover](../packages/daemon/src/handoff-host.ts) can return a shell command for any terminal. Use the same native login and environment. Close the session before running `shipbox daemon run-acp <order> --handback`. Use `--runner` and `--model` to make an explicit switch. Shipbox checks a bound Codex login and the paired directories before offering a new terminal command. The adapter checks again before resuming the thread in a worker. A known AGY slot must match at takeover. Pi confirms a resumed conversation by returning its original ID. An unused terminal command can be withdrawn without starting a session. A missing thread can be rebuilt from the order before the first action. Authentication errors and locks stop the run.

A disposable daemon exercised a real Codex worker, live notes, takeover, the open-terminal conflict, handback, cancellation and missing-thread recovery. A second run switched from Codex to Pi with uncommitted changes in paired worktrees. A person added a requirement in the native Pi terminal. The resumed Pi worker implemented it and recorded it on the order. A new Codex thread recovered it from that record before calling a tool. Open items include real quota exhaustion and distribution and upgrade policy for the separately installed adapter.
