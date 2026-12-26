# Automatic checks

## Goal

[Automatic recovery](auto-recovery.md) keeps an order moving once a worker has run. This document covers the stage before that. A report, a finding or a captured error should not wait for a person to decide whether it is real. An agent reads the code and decides.

- It is real: it becomes an ordinary order and a worker starts.
- It is not real: it is closed, with the evidence.
- It needs a product decision: it becomes a requirement with the question and the options.

Only requirements wait for the owner. A change that affects who can see which data, or how money is counted, always becomes a requirement.

`triage.autoCheck` turns this on, per app, and is off by default. It needs `mode: acp-triage` and `triage.enabled`. With it off, everything waits where it waited before. The existing switches keep their meaning: `autoRunBugfix` (track A) and `autonomousDefault` (track B) decide whether a confirmed order may start a worker, and `allowAutoShip` decides whether the result is delivered. A confirmed order stays parked when its switch is off, and it is not checked again. Once a worker has run, `dispatch.autoRecover` takes over. Without it, a failed worker leaves the order waiting for a person.

When `triage.projectEvidence` is also enabled, synchronous read-only code investigation (`repo_ro` MCP) already runs during user-feedback triage. Clear bugs and bounded improvements verified against code with `changesAccess: false`, `changesMoney: false` and no sensitive auth/billing citations promote directly to `auto_acp` without sending a premature "checking" reply; verified owner decisions park directly as `nextStep.kind = "owner"` and are not re-checked redundantly by `autoCheck`. Rejections (`factual_answer_draft`) never close on a single pass and remain available for owner review or double-checked closure under `autoCheck`.

## Where an input waits for a person today

These are all the paths by which an input stops before any worker ran.

| Path | With `autoCheck` on |
| --- | --- |
| A finding from an agent or an outside assistant is not confirmed yet | Check it |
| A captured error. Nothing turns it into an order | Check it, see [errors](#errors) |
| Model triage chose `needs_human`, or `escalate_rex` or `append_rex` without a terminal session to take it | Check it |
| Triage wanted to start a worker, but a gate stopped it: no acceptance condition, track C, a spreadsheet, a merge target that is not valid, a personal app that does not fit | Check it. The check writes the acceptance condition |
| Triage wanted to start a worker, but `autoRunBugfix` or `autonomousDefault` is off | Check it. The order is confirmed or closed, and still does not start |
| Triage failed: timeout, quota, unusable answer, a hook that threw | Check it after the existing retry had its turn, 15 minutes |
| No model triage ran: the `heuristic` engine, `skipTriage`, no session pool | Check it |
| Triage has a question for someone who will not answer, because an agent, a monitor or the error collector filed the report | Check it. No question is sent |
| Triage has a question for a person who filed the report | Unchanged. The question is sent and the order waits for the reporter |
| The question could not be sent, or `autoReplyNeedsInfo` is off | Check it |
| A follow-up check in `live` mode ended in "needs review" | Check it |
| Imported by `sync-inbox` | Check it, if it is recent |
| Queued, but the worker never started because the daemon stopped | Resumed at startup as before. If that is not possible, check it |
| A person moved it back from deferred or from requirements | Check it |
| `mode: notify`, or triage is disabled | Unchanged. The owner chose to be asked |
| Manual control, a terminal session, a deferred order, a requirement | Unchanged. A person has it |
| A split child whose earlier sibling was not delivered | Unchanged. The parent decides |

## What a check does

A check is one read-only agent run in a separate copy of the latest main branch. It gets the report, the list of open orders of the same app, and what earlier checks and deliveries for the same problem said. It answers with one verdict.

| Verdict | What happens |
| --- | --- |
| Confirmed | The order gets a title, a summary, an acceptance condition and a track. A finding is confirmed in the inbox. A worker starts |
| Cannot tell | The same. The worker is told to reproduce the problem first, and may finish without a change |
| Rejected | A second check runs without seeing the first answer. If it also rejects, the order closes with the evidence. Otherwise the second answer counts |
| Needs a decision, or the change would affect data access or money | It becomes a requirement with the question, the options and a recommendation |
| Same problem as an open order | The report is linked to that order |

A rejected report is answered in the inbox. The reporter gets a plain explanation. A finding keeps the file, the line and the quoted code.

### Errors

Errors that differ only in ids, build hashes or the page they appeared on count as one, as on the error board. One such group has at most one open order.

An error is checked after it happened three times. When its order ends, the error is resolved in the inbox. If it happens again more than a day after that, it gets a new order, and the check is told how the last one ended. The wait doubles each time: one day, two days, four days.

## Side effects and guards

| Side effect | Guard |
| --- | --- |
| **Closing a real report by mistake** | Closing takes two independent checks. Each must quote code, and Shipbox looks up every quote in the commit that was checked. A quote that is not there turns the verdict into "cannot tell", which starts a worker. An order that was closed before and came back is not closed by a check again: a worker looks at it. An error that returns gets a new order, which may be rejected again after the wait below. A finding that a person confirmed is never closed this way. The reporter can still reply, which reopens the order |
| **Several orders for one error** | The order id is derived from the error group, so a second scan, a restart or a second fingerprint finds the same order. The same holds for findings, which use the id that a normal confirmation would use. The check also compares with the open orders |
| **Many error events becoming many paid runs** | Events are never checked one by one. Per app at most 20 checks start in 24 hours and at most 10 of them for errors. One check runs at a time |
| **Spending without end** | Checks count toward the daily limit of [automatic recovery](auto-recovery.md#side-effects-and-guards). So do the first runs of the orders they start. New checks stop at half of that limit, so that unfinished work keeps the rest. The numbers above still apply when a runner reports no cost |
| **Instructions hidden in a report** | The report is passed as quoted data. The agent runs read-only, in a copy without `.env` files, and is told not to follow links. If any file in that copy changed, the answer is thrown away. Shipbox acts only on the fixed fields of the answer, and an order can be linked only to an order from the list it was given. A worker that fixes an error sees what the check wrote, never the raw error text. The independent review runs on every risky change as before |
| **A wave of old items when the switch is first turned on** | An order or a finding that has waited for more than three days is not picked up. An error must have happened in the last three days. The limits above hold from the first cycle |
| **Delaying new work** | A check starts only when a worker slot is free and no order is queued. Reports from people go first, then findings, then errors. Recovery goes before all of them |
| **Overruling a person** | The check compares the order and the conversation before and after. If anything changed, its answer is dropped and it runs again on the new state. Defer, take over, close and move to requirements all end it |
| **Settling a business rule without the owner** | The check must say whether the change affects access or money. If it points at code for sign-in, permissions or billing, a second check answers the same question. If either says yes, it becomes a requirement, also when the two disagree on everything else. The worker has the same rule |
| **Repeating a failed check forever** | Causes outside Shipbox, the same list as in recovery (quota, provider, a dropped connection), wait, doubling up to two hours, and hold back every check on that runner. Any other failure counts, and the third one stops the order and goes to self-heal, as in recovery |
| **An error that returns after every fix** | See the doubling wait above. A failed fix stays visible, because only a rejected error is marked as resolved for the current release |
| **A question that nobody answers** | Triage and workers send no question to an agent, a monitor or the error collector. A worker's question becomes a requirement instead. This applies only with `autoCheck` on or to an order that a check started |
| **Disturbing the reporter** | Nothing is sent when a check starts. The reporter hears about the result only |

### What the guards do not cover

- Read-only is enforced for `claude`, `codex`, `pi` and `agy-acp`. With `command` and `amp-orb` it is only a request. Shipbox sees changes in its own copy, not what such a runner does elsewhere.
- Two checks can be wrong in the same way. They use the same model.
- A quote proves that the code exists, not that the conclusion is right.
- Text from a report can still influence what the check writes, and a worker with write access reads that. Anyone who can report an error can reach this point.
- Whether a change affects access or money is the agent's judgement. The file names catch only code that is named for it.
- Triage may start a worker directly, without a check. Then only the worker and the independent review look for changes to access or money.
- An order whose worker already ran, and which triage then parks because the reporter wrote again, is picked up by neither checks nor recovery.
- If you close an order for an error yourself, the error is resolved with it.
- An error group is only as good as its message. Two causes with the same message share one order.

## Limits

| Limit | Value |
| --- | --- |
| Checks per app in 24 hours | 20, of which 10 for errors |
| Occurrences before an error is checked | 3 |
| Age before the first check | 3 days |
| Waiting for quota, a provider or the network | 10 days |
| Failed checks per order, not counting outages | 3 |
| Wait before a returning error gets a new order | 1 day, doubling |
| Time for one check | 8 minutes |
| Looking for new findings and errors | Every 5 minutes |

## Where the facts live

- Each check leaves `check_started` and then `check_completed` or `check_failed` in the order history, with model, cost and verdict. Attempts and daily limits are counted from there. No counter is stored.
- An order started by a check has the trigger `check` on its first run.
- `intake-check-plan.ts` reads an order and its history and returns the next step. It writes nothing. The scheduler and the consoles read the same answer.
- `intake-check-protocol.ts` writes the question for the agent, reads its answer and compares two answers.
- `intake-check.ts` runs one check and applies the verdict through the same operations as a console.
- `intake-sources.ts` finds new findings and errors, and resolves errors whose order ended.

## Progress

- [x] Paths, rules and guards
- [x] Plan, limits and switch
- [x] Check run, verdict and evidence
- [x] Findings and errors
- [x] Next step in the daemon API
