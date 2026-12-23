# Automatic recovery

## Goal

Shipbox is a pipeline. An ordinary work order should end in a delivery, a reply or a closure without a person pressing retry. A merge conflict, an unfinished review or an interrupted deployment is work for the pipeline. If it cannot finish, Shipbox or its environment is broken, and that is what the owner should see.

Only requirements need the owner's decision. A change that affects who can see which data, or how money is counted, always becomes a requirement.

`dispatch.autoRecover` turns this on, per app, and is off by default. With it off, an order stops where it stopped before. `allowAutoShip` still decides whether anything is delivered.

## What the pipeline does when it stops

| Where it stopped | What happens next | Limit |
| --- | --- | --- |
| Fetching `origin` failed | Two quick retries inside the command, then the delivery is retried later | 8 |
| Independent review did not finish | Run the review again on the same commit | 3 per run, then later runs |
| Independent review found a defect | The finding goes back to the original session. The worker fixes it, or answers it with evidence and the review runs again | The existing repair rounds |
| Merge conflict or a failed check after the repair rounds | Start again from the latest main branch with the heavy model | 1 rebuild per chain |
| The main branch itself is broken | Wait until the main branch moves, then continue | None |
| Model quota used up | Wait and continue, one order at a time per runner | None |
| Daemon stopped, worker interrupted, provider error | Continue the same session | 8 |
| Any other worker failure | Continue twice, then one rebuild | 3 |
| Deployment interrupted or its result unknown | Run `deploymentCheckCommand`. Record the delivery if the new version is live. Publish again only if the command reports a version that does not contain the commit | 4 |
| Deployment unknown and no `deploymentCheckCommand` | Stop. Nothing can prove which version is live | 0 |
| The environment refuses (permission, disk) | Stop | 0 |
| The worker proposed a split | Apply it | 1 |
| The worker needs a product decision | Move the order to requirements with the question and the options | – |

Waiting doubles after each attempt for the same cause, up to two hours. Six automatic runs that were not just waiting end the chain. Any action by a person starts a new one.

## Never recovered automatically

A cancelled run, an order under manual control or handed to a terminal session, a requirement, a split parent, and an order whose earlier sibling has not finished. An order that waits for a delivery decision stays there while `allowAutoShip` is off.

## Where the facts live

- Attempts are counted from the run history. Automatic runs carry the trigger `recover` or `rebuild`. No counter is stored.
- `recovery-plan.ts` reads an order and its runs and returns the next step, its time and its cause. It writes nothing. The scheduler and the consoles read the same answer.
- `recovery.ts` runs due steps through the same operations as the buttons in a console. The reconciler calls it.
- A rebuild keeps the earlier work under `refs/shipbox/superseded/` until the order is closed.

## When recovery gives up

One stopped order is enough to start self-heal. It may change Shipbox, restart the daemon with `--drain`, and then the affected orders continue once more. The same fault, identified by app, issue code and normalized error line, is repaired once in seven days. After that the order shows as stopped with one button to resume.

## Progress

- [ ] Fetch retries, review reruns and review repair
- [ ] Recovery plan and scheduler
- [ ] Rebuild from the latest main branch
- [ ] Redeploy after a verified miss
- [ ] Self-heal for a single order
- [ ] Recovery state in the daemon API

Not covered yet: findings and reported errors still need a person to turn them into orders. A broken main branch is only waited for, never repaired.
