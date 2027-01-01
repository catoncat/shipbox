# Read these 8 rules before changing Shipbox

[English](engineering-principles.md) · [简体中文](engineering-principles.zh-CN.md)

Shipbox routes user feedback to the person or AI that can solve it, then sends the result back to the user. Maintainers should always be able to see who is working on an order, what it cost, and whether the user actually got the fix.

**1. Find a real example before adding a rule.**
Name who loses out without it; if you cannot, do not add it. When two paths do the same thing differently, ask whether both need to exist. Earlier versions had separate rules rewriting error text, which only made debugging harder; keeping the original text replaced all of them. Before shipping, look once more and delete unused code.

**2. Decisions that affect people or money belong to the owner.**
That includes who can see data, whether AI may change code automatically, and what costs money. Present a concrete example, your recommendation, the cost, and the trade-offs. Technical details you can verify yourself do not need a question.

**3. AI never submits on a user's behalf.**
AI may draft a message, and it goes out only when the user clicks send—with the exact text they saw. Duplicate clicks count once. Earlier versions let AI-discovered issues enter the queue directly. Now they wait for a person by default, or—with [automatic checks](auto-check.md) on—a separate read-only AI verifies them against the code. [Observation confirmation](../packages/server/src/db-observations.ts)

**4. One order has at most one writer at a time.**
Once a person takes over, the previous AI cannot keep mutating the order even if its process is still winding down, or it would overwrite the new result. Order state changes only through one transition entry point; the UI displays recorded facts directly instead of guessing. [Work-order transitions](../packages/daemon/src/work-order-transitions.ts)

Workers can develop different orders in parallel. Each order delivers only its own changes. Even a clean checkout can contain another developer's unpublished commits. Leave those commits in place and use the published branch as the base for delivery. [Who owns delivery](architecture.md#who-owns-delivery)

**5. Report only the step that actually happened.**
"Tests passed", "merged", and "deployed" are three different facts. Earlier bugs reported an order as live before it was deployed. Report live only after confirming the new version is actually running; if you cannot tell, check first. After a page changes, old screenshots no longer count as proof. [Ship execution](../packages/daemon/src/ship-execute.ts) · [Delivery checks](../packages/daemon/src/delivery-checks.ts)

**6. Retry only the step that failed.**
Resume a dropped event stream from its cursor; resend an undelivered reply. If an agent stops mid-run, inspect what it already changed and continue once. If it still fails, keep the worktree intact for a person by default. With [automatic recovery](auto-recovery.md) on, the pipeline continues, rebuilds, or verifies the live version according to the failure cause—under explicit run and budget caps, preserving prior changes before any rebuild. If it cannot tell whether a release went live, it does not publish a second time. [Worker session resume](../packages/daemon/src/acp-worker-session.ts) · [Outbox retry](../packages/daemon/src/cloud-outbox.ts)

Keep development separate from the running daemon. The scheduler loads at startup and each new worker reads code from disk. Changing one while the other is running can leave accepted orders without a worker. When several orders hit the same [release failure](auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails), fix the shared cause once and verify each order separately.

**7. AI interprets intent; code checks facts.**
"I manually sort the customer sheet every week" might be a bug report or a feature request—let the AI read the context. Earlier code overrode AI triage with keyword rules; that is gone. Code enforces permissions and required fields. When a user clicks "Resolved", close the order directly instead of paying an AI to guess. [Feedback triage](../packages/daemon/src/plugin-acp-triage.ts)

**8. Closing a report is stricter than starting work.**
A false start costs one run; a false close buries a real problem. Automatic checks close a report as invalid only when two independent read-only checks both reject it and code verifies the verbatim source lines they cite. When no citation matches, the agent tries to reproduce the issue first. Anything affecting data access or money goes to the owner. [Automatic checks](auto-check.md)
