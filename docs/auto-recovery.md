# Automatic recovery

## Goal

Shipbox is a pipeline. An ordinary work order should end in a delivery, a reply or a closure without a person pressing retry. A merge conflict, an unfinished review or an interrupted deployment is work for the pipeline. If it cannot finish, Shipbox or its environment is broken, and that is what the owner should see.

A worker settles what a request leaves open and says what it chose. It stops for the owner only when someone would see or operate data they cannot today, when real payments or pay would change, or when an operation on real data cannot be undone. The order then waits with one question and a recommendation, and the owner's answer starts it again.

`dispatch.autoRecover` turns this on, per app, and is off by default. With it off, an order stops where it stopped before. `allowAutoShip` still decides whether anything is delivered.

## What the pipeline does when it stops

| Where it stopped | What happens next | Limit |
| --- | --- | --- |
| Fetching `origin` failed | Two quick retries inside the command, then the delivery is retried later | 20, about a day |
| Independent review did not finish | Run the review again on the same commit | 3 per run, then later runs |
| Independent review found a defect | The finding goes back to the original session. The worker fixes it, or answers it with evidence and the review runs again | The existing repair rounds |
| A failed check or deployment | The original session gets the complete output of the command, not only its end. If it finds nothing wrong in the code, the same commit is checked once more | The existing repair rounds, 1 rerun per commit |
| Merge conflict or a failed check after the repair rounds | Start again from the latest main branch, stepping up one model tier (`economy` → `standard`, `standard` → `heavy`) | 1 rebuild per chain |
| The main branch itself is broken | Wait until the main branch moves, or six hours. Bring the new main branch into the order's branch and let one order try before the others | Cost limit |
| Dependencies could not be installed, and the checks then missed a package or a tool | An outage is waited out, and each retry only repeats the installation. With any other error, such as a stale lockfile, the new main branch is brought into the order's branch and a worker continues with the error in its task. A missing command or a refused login stops | 20, 1 or 0 |
| Model quota used up | Wait, then let one order per runner try before the others | Cost limit |
| The model service failed, or the connection dropped | Wait, then let one order try before the others, in the same worktree. This never starts self-heal | 20, about a day |
| The model service ended a reply halfway | The same, but it may be the request itself | 8 |
| Daemon stopped | Continue in the same worktree. A new session reads what is already there | 8 |
| Any other worker failure | Continue twice (`economy` steps up to `standard` on the first retry), then one rebuild | 3 |
| The deployment command failed | A network error or a held lock is retried. An unknown failure is retried once, then a worker reads the output | 8, or 1 |
| Another deployment held the lock after the push | The command stopped before it reached the target. Wait for the lock and run it again | As above |
| Customer installation busy before the switch | Wait 1, 2, 4 and 8 minutes. Check the running release before retrying the same approved revisions. A lost response permits only a status check. See the [driver contract](hooks-and-runners.md) | 4 automatic retries |
| Deployment interrupted or its result unknown | Run `deploymentCheckCommand`. Record the delivery if the new version is live. Otherwise see [publishing twice](#side-effects-and-guards) | 4 checks, 1 publish |
| Deployment unknown and no `deploymentCheckCommand` | Stop. Nothing can prove which version is live | 0 |
| The environment refuses (permission, disk) | Stop | 0 |
| The worker proposed a split | Apply it | 1 |
| The worker needs one of these decisions | Wait with the question and a recommendation. Commits stay on the branch | – |

Waiting doubles after each attempt for the same cause, up to two hours. Six automatic runs that were not just waiting end the chain. So does the cost limit below. Any action by a person starts a new chain.

### When a push succeeds and the runtime update fails

A documentation order and a later console order both reached the remote main branch. Both stopped with `fatal: Not possible to fast-forward, aborting.` The old release script pushed from the publishing checkout, then ran `git pull --ff-only origin main` in the checkout that ran the daemon. A developer had an unpublished commit there. The [isolated publish](architecture.md#who-owns-delivery) protected the commit and the pull refused to overwrite it. Neither order had source conflicts to resolve.

1. Compare the owner's request with the [delivery record](architecture.md#what-a-result-means) in `shipbox daemon work-orders --id ID --json`. A preview link, a merge and a running release need different evidence. Both orders recorded `merged=true`, `pushed=true`, `deployed=false`.
2. Find `shipCommand` in `shipbox daemon policy --app APP --json` and match the failed step to the saved command output. A rejected push means the remote may have advanced. A refused pull **after** a confirmed push calls for inspection of the destination. Check the path used by the running service and the path the script updates. The old script used the first worktree by default. New [source installations](source-release.md) use a separate directory for each revision.
3. In the runtime checkout, check the branch, then compare the cached and remote tips. If the hashes differ, the local comparison is stale. Keep local commits, including any [adopted repair](#what-the-guards-do-not-cover), out of the order. Leave the developer's branch intact.

   ```sh
   git status --short --branch
   git rev-parse origin/main
   git ls-remote origin refs/heads/main
   git log --oneline --left-right HEAD...origin/main
   ```

4. Check each affected target before retrying. Record what the remote accepted and what is known to be live. If the destination needs repair, fix it once through the release process. Recheck every order against the observed result, including later edits, reverts and changes of ownership. Keep an unverified deployment open.

A change to `scripts/ship.ts` needs the normal project review and release path. The [self-repair checks](../packages/daemon/src/self-repair.ts) exclude scripts and the recovery planner. Starting a repair agent with a fresh conversation leaves those checks in force.

The [release command](../scripts/ship.ts) reports the failed phase, destination and commit in `SHIPBOX_RELEASE_FAILED` after a push. Match that commit with the confirmed push before assuming that the runtime needs repair. A Git error alone cannot establish which command failed. A failed command and a command whose outcome is unknown have [different retry rules](#side-effects-and-guards). Without a probe, a successful deploy command can count as deployment evidence. A failed command alone cannot tell you which targets changed.

A later deployment can [close eligible orders or upgrade closed merge-only orders](../packages/daemon/src/ship-recovery.ts). For an order in `needs_human`, Shipbox requires a failed run whose only remaining error matches the recorded release failure, a confirmed push and an observed revision that still carries the change. A new question, a pending instruction, a preview request or a takeover keeps the order open. See the [recovery checks](architecture-roadmap.md#recovering-a-shared-release).

A follow-up can finish on a newer main with no changes left to deliver. If the original push still lacks confirmation, Shipbox checks the running revision. This requires [automatic checks](auto-check.md), automatic delivery and a deployment probe. Customer installations keep their own paired release checks.

- If Git shows the original change survived and the running version includes the follow-up, Shipbox can close the order without calling a model.
- If later edits overlap, one read-only check compares the request with the running code. It uses the existing check budget. Shipbox checks the cited text against the live commit and requires evidence from a file the order changed. Each run gets at most one such inspection per live revision.
- Before closing, Shipbox checks the version, conversation and ownership again. A revert, an unclear answer or a change during verification keeps the order open. The original failed delivery stays in the history.

### A failed installation does not stop the first run

The setup step of a project can be optional. Take an order that changes one sentence, in a project whose `scripts/ensure-worktree.ts` starts a local database. Docker is off, so the script fails, and the change still passes its checks and ships. If every failed setup stopped the run, that project would deliver nothing until someone started Docker.

So the checks decide. The worker starts anyway, and the installation becomes the cause only if the check output names a missing package or tool. From then on the order is known to need its dependencies. Its next run installs them first and ends before the agent starts if an outage or a missing command is still there.

## Side effects and guards

Each row is something recovery could make worse, and the rule that prevents it.

| Side effect | Guard |
| --- | --- |
| **Publishing twice, or over someone's rollback** | Publish again only when the previous command did not exit successfully, the check command reports a version, and that version is an older commit on the same line of history. If the commit was reverted, overwritten, or another version is live, stop. One extra publish, after two checks. A command that reported a failure is retried without this proof, but no recovery step starts once the merged change was reverted on the main branch |
| **Spending without end** | `dispatch.recoverBudgetCny` limits what automatic runs may cost per chain, default 20. All automatic runs together stop at five times that amount in 24 hours. Until there is room again, the order is shown as waiting for a person. The count limits still apply when a runner reports no cost |
| **A wave of old orders when the switch is first turned on** | An order whose last run ended more than three days ago is not picked up. Ten days for quota and a broken main branch |
| **Every order failing for the same reason at once** | Quota, provider, network, installation and main branch failures share one wait. One order tries first. At most one recovery starts per reconcile cycle |
| **Paying a worker that cannot succeed without its dependencies** | Only the first run can cost money this way. After that, the installation has to succeed before an agent starts, unless the agent may be able to repair it |
| **Blaming an optional setup script for a real defect** | The check output has to name a missing package or tool. Otherwise the failed check stays the cause, and its last line mentions the installation |
| **Continuing on a half-finished installation** | A failed `pnpm install` is repeated before the next run, even if it left a `node_modules` folder |
| **Delaying new work** | Recovery starts only when a worker slot is free and no order is queued |
| **Repeating a run every few seconds because a person's note is still unread** | The note asks for another run only if it arrived during the last one, and never while a service is missing. Otherwise the failure keeps its own wait and limit, and the next run reads the note |
| **Losing earlier changes in a rebuild** | Uncommitted files are committed first and the old tip is kept as a Git ref in the same repository. If that fails, there is no rebuild |
| **Overwriting a person's edits** | If the worktree or its branch changed more than a minute after the last run ended, recovery leaves the order alone until a person acts |
| **Settling a business rule without the owner** | Every worker prompt lists the decisions that belong to the owner and asks for `defer`, which stops the order with one question. The independent review still runs on every candidate |
| **Arguing a real finding away** | The worker may dispute a finding once per commit. The reviewer decides again from the code. An unfinished review never counts as a pass |
| **Repeating work outside the repository** | Every automatic run is told to check what earlier runs already did. A rebuild also lists how they ended |
| **Disturbing the reporter** | Automatic runs do not touch the feedback status or post messages when they start. Results are sent as before |
| **Fighting the operator** | Cancel, close, take over and move to requirements all end the chain. Nothing starts while the daemon drains or stops |
| **Hiding a weak pipeline behind retries** | Automatic runs appear in the order history with their cause and cost |

Self-heal changes the program that runs everything else, so it has its own switch, `selfHeal.autoRepair`, off by default. It works only when the daemon runs from a source checkout, because an installed release has no source to change. Without it, self-heal keeps investigating without changing anything.

- Shipbox creates a separate worktree from the commit that is running and starts the agent there. The agent commits to a local branch and does not push.
- The agent is told not to change the daemon configuration, delivery commands, credentials or project repositories.
- Only `shipbox daemon adopt-repair` moves the running checkout. It refuses a repair that touches build files, scripts, its own guards, the recovery limits or the database schema, or that removes, skips or thins out tests. It runs `typecheck`, `verify:state`, and `test` in that order on the repair commit. A failed state check stops the repair before the full test suite starts.
- The restart drains, so running orders finish first. If the new process does not answer steadily or does not reconnect to the event stream, the checkout goes back to the previous commit and the daemon restarts again. This part runs in its own process, so closing the agent's window does not skip it.
- One repair at a time, once per fault in seven days, within `maxLaunchesPerHour`.
- It needs the macOS service, because something has to start the daemon again, and Rex, like the other self-heal sessions. The daemon must run from `shipboxRepoPath`. Without these the order stays stopped and visible.

### What the guards do not cover

- A person who rolls back on the hosting platform, without Git, after an interrupted publish looks the same as a publish that never finished. That version may be published again once.
- `shipCommand` can run twice for the same commit. After an interrupted publish you can prevent that by leaving `deploymentCheckCommand` unset, and Shipbox will stop instead. A command that fails is retried either way, so it must be safe to repeat.
- The cost limit is checked between runs. One run can exceed it. `workerTimeoutMs` bounds a single run.
- Deployment recovery reads the current cycle's receipt first. A busy refusal must identify the original release. Waiting for that release leaves the development retry budget intact. Manual batches stay together until the owner selects the same orders again.
- Worker failures are classified from the error text of the runner. An unknown text takes the row "Any other worker failure", so an unrecognised quota message wastes a few runs before the order stops.
- A missing dependency is recognised from the last lines of the check output. With an unknown text the failed check stays the cause.
- If an optional setup script always fails and the order's own code imports a package that does not exist, the setup script is blamed.
- The temporary checkout for a deployment installs dependencies too. A failure there is still only logged, and the deployment command reports its own error.
- Rules for the agent in a prompt are instructions, not enforcement. This applies to business rules and to what a repair agent does outside its worktree.
- An adopted repair is a local commit on the running checkout. Someone still has to review and push it, and a later `git pull` can conflict with it.
- A change can pass every check and still be wrong. More orders will now reach that point without anyone looking.
- The kept Git refs live on the same disk as the repository.

## Resuming by hand

Some causes only a person can remove, for example an empty account or a missing permission. Several orders have usually stopped for that same cause. `GET /api/faults` lists stopped orders by cause and `POST /api/faults/:id/resume` continues all of them. On the command line these are `shipbox daemon faults` and `shipbox daemon resume <faultId>`. Both work with `dispatch.autoRecover` on or off.

| Cause | Which orders belong together |
| --- | --- |
| Quota, model service, dropped connection | Every order on that runner, across apps |
| Network, broken main branch, failed installation, stopped daemon, unknown deployment | Every order of the app unless the release identifies a failed target |
| Confirmed push and failed release step | Orders of the app with the same failed target and phase |
| Failed run, failed check, failed deployment, unfinished review | Orders of the app with the same error text, ignoring numbers, paths and ids |
| Anything else, such as a conflict or a review finding | Each order on its own |

One order goes first. The others start when it finishes without a fault. For a quota, model service, connection or network fault, ten minutes of running are proof enough, because these show at once. If it stops for the same cause, the request ends and nothing else starts. If it stops for another cause, the next order tries.

An order that already has an automatic step takes that step now, and it counts like any other automatic run. While the quota is still empty, each try therefore also doubles the next wait. An order without one gets a retry by the person, which starts a new chain. The history shows the difference.

| Side effect | Guard |
| --- | --- |
| **Spending on every order while the cause is still there** | One order tries first, as above |
| **Resuming orders that stopped for another reason** | The whole error is compared. When the texts differ, the orders stay apart. Two causes with identical text still end up together |
| **Publishing twice** | An unknown deployment is never repeated by a joint request. Without a check command the order is left out, with one it keeps its schedule |
| **Publishing where that is not allowed** | With `allowAutoShip` off, a joint request only starts workers |
| **Overriding a person** | Orders with edits made after the last run and orders whose change was reverted are left out, and the response says why. Once detected, automatic recovery stops checking those orders until a new run starts or the daemon restarts. Any later action on an order withdraws the request for it |
| **Crowding out new work** | A step still needs a free worker and an empty queue |
| **An old request acting much later** | It expires after 24 hours |

A request is not held back by the daily limit for automatic runs, because a person asked for it. Pressing it often can therefore cost more than that limit. Reporters see the same progress update as after a single retry, once per order and only when that order really starts.

Self-heal groups more loosely, by the first line of the error, because every new fault there can cost a paid repair.

## Never recovered automatically

A cancelled run, an order under manual control or handed to a terminal session, a requirement, a split parent, and an order whose earlier sibling has not finished. An order that waits for a delivery decision stays there while `allowAutoShip` is off.

## Where the facts live

- Attempts are counted from the run history. Automatic runs carry the trigger `recover` or `rebuild`. No counter is stored.
- `recovery-plan.ts` reads an order and its runs and returns the next step, its time and its cause. It writes nothing. The scheduler and the consoles read the same answer.
- `install-failure.ts` words a failed installation and reads from that text whether waiting, a person or a worker can help.
- `recovery-faults.ts` groups stopped orders by cause. A joint request is a `resume_requested` event on each order, so it survives a restart. No group is stored.
- `recovery.ts` runs due steps through the same operations as the buttons in a console. The reconciler calls it.
- A rebuild keeps the earlier work under `refs/shipbox/superseded/` until the order is closed.

## When recovery gives up

One order that used up its attempts, or that the environment refused, is enough to start self-heal. An order that stopped because of its budget, its age, a person's edit or a revert is not. Neither is one whose dependencies cannot be installed, because no repair of Shipbox helps there. With `selfHeal.autoRepair` it may fix Shipbox, and each affected order then continues once more. A fault is identified by app, issue code and normalized error line. If the same fault returns, the order stays stopped until a person resumes it. While recovery is on, self-heal no longer reacts to single worker failures, because recovery handles those first.

## Progress

- [x] Fetch retries, review reruns, review repair and product decisions found during repair
- [x] Recovery plan and scheduler
- [x] Rebuild from the latest main branch
- [x] Redeploy after a verified miss
- [x] Recovery state in the daemon API
- [x] Self-heal for a single order
- [x] Stopped orders by cause, and one request to resume them
- [x] A failed dependency installation as a cause of its own

Findings, captured errors and orders that triage parked before any worker ran are handled by [automatic checks](auto-check.md), which have their own switch.

Not covered yet: a broken main branch is only waited for, never repaired.
