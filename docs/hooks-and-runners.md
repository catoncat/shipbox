# Agent Runners & Lifecycle Hooks (`@shipbox/daemon`)

`shipboxd` is designed so you never need to fork Shipbox to adapt it to your coding agent, multi-account setup, model router, or notification pipeline.

## Safe-by-Default Policy

Inspect `shipbox daemon policy --app demo-web --json` locally before making changes. A fresh profile uses `mode: notify`, `triage.engine: heuristic` and disables automatic bug fixes, replies and shipping. [Policy source](../packages/daemon/src/policy.ts) defines defaults and per-app overrides.

`dispatch.maxConcurrentWorkers` (`--max-workers N`) caps total concurrent workers; set `perApp.<appId>.dispatch.maxConcurrentWorkers` (`--app <appId> --max-workers N`) to cap one project further while waiting projects share remaining slots round-robin.

## Start with one project

After [connecting the inbox](getting-started.md), choose an installed runner. The example enables model triage on a new test app. It can incur fees and send report content to a provider. Existing policies may also include automation. Inspect the resolved settings before starting the daemon.

```sh
shipbox daemon policy --app demo-web --mode acp-triage --engine runner --runner claude --include-screenshot false --auto-bugfix false --auto-ship false
shipbox daemon policy --app demo-web --json
```

Use `--triage-model` and `--worker-model` with model IDs available to the selected runner. `--economy-worker-model` and `--heavy-worker-model` override the track model when triage selects a tier. An explicit `run-acp --model` takes precedence. Check a single authorized run before enabling automation. [Delivery receipts](architecture.md#what-a-result-means) distinguish a merge from a deployment.

`--auto-recover true` lets stopped orders continue, rebuild and ship again without a person. It starts paid runs on its own, so read [the rules, limits and side effects](auto-recovery.md) first. `--auto-check true` does the same for the stage before a worker runs: an agent checks findings, captured errors and parked orders against the code, then starts, closes or turns them into requirements. See [automatic checks](auto-check.md). `dispatch.recoverBudgetCny` in the daemon configuration limits the cost per order. `selfHeal.enabled` with `selfHeal.autoRepair` also lets it repair and restart Shipbox itself. All of them are off by default.

## What a worker finds in its worktree

Shipbox prepares dependencies before the agent starts. The first match applies:

1. `dispatch.bootstrapCommand`, if you set one.
2. A `pnpm-lock.yaml` in the project root: `pnpm install --frozen-lockfile`.
3. The project's own `scripts/ensure-worktree.ts`.
4. A `bun.lock` or `package-lock.json` in the project root: `bun install --frozen-lockfile` or `npm ci`.
5. Otherwise Git-ignored `node_modules` folders (including sub-packages such as `server/node_modules`) are copy-on-write cloned from the main checkout when the filesystem supports block sharing, or linked on other filesystems.

For pnpm and Bun, Shipbox first copies `node_modules` from the main checkout if the filesystem can share disk blocks, such as APFS, Btrfs or XFS with reflinks. The installer then only corrects differences. On other filesystems it installs from the package cache. When a project uses `scripts/ensure-worktree.ts` without a root lockfile, Shipbox clones any Git-ignored `node_modules` folders before running the hook so parallel worktrees and isolated publish checkouts do not share mutable caches inside `node_modules`. Set `bootstrapCommand` for projects in other languages or with several lockfiles.

The agent decides which checks its change needs. Set `dispatch.verifyCommand` to the command that must pass before every merge, and keep it short, because it runs for each order. If your machine cannot run many heavy checks at once, lower `maxConcurrentWorkers` or let the check command take a lock, so small orders keep running.

If the project commits build output, parallel orders conflict in those files although their source does not. Mark the files in `.gitattributes` and set `dispatch.generateCommand` to the command that writes them:

```gitattributes
dist/** linguist-generated
```

Shipbox then merges the latest main branch into the order branch before the checks, runs the command and commits its output. The checks see what will be merged, and a conflict in marked files needs no agent. A conflict in source files still goes to the agent. The command may only change marked files. Without this setting Shipbox merges main at publish time and does not rebuild anything.

Some clashes appear only once two orders are on main, although Git merges both without a conflict. Parallel orders can take the same database migration number, for example. Set `dispatch.afterMergeCommand` to a command that settles this:

```json
{ "perApp": { "demo-web": { "dispatch": { "afterMergeCommand": "bun scripts/renumber-migrations.ts" } } } }
```

Shipbox runs it right after it merges an order into main and before it publishes, one order at a time. `HEAD^1` and, in a project with a remote, `origin/main` are main without the order. What the command changes becomes part of the merge commit, so the deployment and an undo treat it as part of the order. If the command fails, nothing is published. With a remote, this happens in a temporary checkout and never in your own folder.

For products with parallel pages, customer:check may return pageDecision (a separate digest) and pageTrials (page, design, state, defaultNew, audience, count, compatible, expiresAt). Use a private customer commit for each approved change. Membership stays outside Shipbox. Keep the application runtime digest independent. Verify customer:pages support before rollout. After approval the paired workflow calls this product script with the customer binding, customer revision, previous and requested decision digests, and expected live release ID. It expects a matching appId, product, customerId, customerRevision, releaseId and digest. Scope-only changes do not redeploy. Missing proof leaves the decision unconfirmed even if Git has advanced. Verify the same decision before continuing. Rolling back application code must never roll back membership.

## Ask for a branch preview

Put a command on its own in a private owner note or discussion before starting development. The most recent instruction sets the destination. A reporter message or an assistant answer cannot authorize publication.

| Owner instruction | Result |
| --- | --- |
| `/local` | Keep the commit in the order worktree for review. |
| `/preview` | With automatic delivery enabled, run the checks and push only the order branch. The summary shows the branch and a GitHub link to the verified revision, or the commit ID for another host. |
| `/ship` | Lift the preview restriction. The project's usual checks and automation settings still apply. |

A preview stays in review. A failed push keeps the local work. A combined order that includes an open preview, a restricted parent's child, or a paired customer workspace keeps its preview local. Use a local runner for previews. The remote Amp runner pushes before checks.

Shipbox also recognizes common requests such as “Push to a branch for review” and “不要推送”. Use the commands for an unambiguous limit. A new instruction cannot undo a push that already started.

## The language an agent writes in

A reply to a reporter always uses the language of that reporter's latest message. This needs no setting.

`dispatch.language` sets the language of what you read: titles, reasons, acceptance criteria and questions. With `auto`, the default, it follows the reporter too. Set `zh` or `en` when your reporters write in other languages than you do, globally or under `perApp`. The web console has it under **Triage**. The setting guides the agent and nothing is translated afterwards, so older orders keep their language.

Short status texts that Shipbox itself writes are stored in Chinese. The widget and the web console show them in English to English viewers.

## Built-in Agent Runners

Choose the default `dispatch.runner` in [Tools and models](../integrations/web-console/README.md#tools-and-models) or with `shipbox daemon policy --runner`. Keep `triage.engine` at `heuristic` for rule-based triage. Model triage follows the selected tool unless `dispatch.modelRoutes.triage` names a different one. See [model settings and presets](api-reference.md#tools-and-models) for the remaining stages.

| Runner | Binary / Invocation | Notes |
| :--- | :--- | :--- |
| `claude` | `claude -p --output-format stream-json --verbose` | Write-enabled runs add `--dangerously-skip-permissions` |
| `codex` | `codex exec --json -C <cwd> [-m <model>] [--sandbox workspace-write] -` | OpenAI Codex CLI |
| `agy-acp` | `agy acp --disable-telemetry` (JSON-RPC 2.0 over stdio) | Persistent streaming ACP session with soft-failure detection & live progress |
| `amp` | `amp --executor local` | Runs in the order's local worktree using the native Amp login. Read-only tasks use MCP tools. Workers can edit files. Shipbox records the native `T-` thread ID to resume the conversation. Amp still contacts its service and can use credits. |
| `amp-orb` | `amp -ox --stream-json --no-archive-after-execute` | Existing remote configurations run in an [Amp orb](https://ampcode.com/docs/orbs). The orb pushes the order branch for the daemon to fetch and verify. It cannot continue local edits or work in paired customer checkouts. |
| `pi` | `pi --mode json --model <model> --thinking <level> [--session <id>] [--approve]` | Pi coding agent (JSON event stream). Set a provider/model ID or use the Pi installation’s own default. See [defaults](../packages/daemon/src/policy.ts); triage uses `--thinking low`, workers/reviews use `high`. |
| `command` | Custom shell template via `dispatch.runnerCommand` / `--runner-command` | Runs via `sh -lc` in the working directory. Read `SHIPBOX_PROMPT_FILE`, `SHIPBOX_CWD` and optional `SHIPBOX_MODEL` |

Setup detects an installed Amp CLI as `amp`. Both Amp runners use the available provider/model IDs from `amp models --json`. Finding the CLI does not establish access to an Orb.

Initial triage prompts have a four-minute deadline. ACP, Pi, Claude and Amp also stop after 90 seconds without activity. For an eligible reporter message, the daemon retries a timeout once in the background using the current app policy. A previous worker run prevents automatic redispatch or closure during recovery. A second failure goes to manual review. Notify-only and shadow modes do not launch recovery.

A [handback](architecture-roadmap.md#returning-to-a-conversation) to a known AGY session passes `ctx.requiredSlot` to the execution hook. Match the original numeric slot or the default account when it is null. An absent property permits normal selection. Check `ctx.excludeSlots?.has(slot)` when considering a candidate. A mismatch stops the handback before the worker sends any input.

Detached workers publish their selected account before the next worker calls `resolveExecution`. Use `ctx.activeSlotCounts` to prefer less busy accounts among those eligible for the requested model. When a provider interrupts work, the next account receives the original task and instructions to resume from the existing checkout, not the previous account’s private session.

Example custom runner command:

```bash
shipbox daemon policy \
  --app demo-web --engine runner \
  --runner command \
  --runner-command 'my-agent < "$SHIPBOX_PROMPT_FILE"'
```

---

## Single-File Lifecycle Hooks (`~/.config/shipbox/hooks.ts`)

Register a local TypeScript or JavaScript module:

```bash
shipbox daemon policy --app demo-web --hooks-module ~/.config/shipbox/hooks.ts
```

Or set `"hooksModule": "~/.config/shipbox/hooks.ts"` in `~/.config/shipbox/daemon.json`.

### Hook Reference (`ShipboxDaemonHooks`)

All hooks are optional. Without a hook, Shipbox uses built-in behavior.

| Hook | Triggered When | Return Value |
| :--- | :--- | :--- |
| `verifyFeedback(ctx)` | Check a structured follow-up query | `Promise<CheckResult \| null>` |
| `onFeedbackReceived(ctx)` | Cloud SSE delivers a feedback/error event | `void` (ideal for Slack/Discord/desktop alerts) |
| `beforeTriage(ctx)` | Before LLM triage runs | `{ skipTriage?: boolean; promptAppend?: string; model?: string; verdict?: AcpTriageVerdict } \| void` |
| `afterTriage(ctx)` | After LLM triage returns a verdict | `AcpTriageVerdict \| null \| void` (override route, track, reason, skills) |
| `selectSkills(ctx)` | Before building the worker/handoff prompt | `readonly string[] \| void` (receives `{ event, route, track, verdict, policy, defaultSkills, availableSkillIds }`) |
| `resolveExecution(ctx)` | Before spawning a triage/worker/handoff process | `ExecutionOverride \| ResolvedExecution \| null \| void` (`bin`, `env`, `model`, `slot`, `launcherPath`, `exhausted`, `exhaustedReason`) |
| `onHandoff(ctx)` | User requests interactive terminal handoff | `{ handled: boolean; targetRef?: string \| null; message?: string } \| null \| void` |
| `onHandoffStatus(ctx)` | User requests handback from a custom terminal | `'open' \| 'closed' \| 'unknown' \| null \| void` |
| `onShipped(ctx)` | After a work order merges and ships | `void` (receives `{ workOrder, policy, dryRun }`) |

For custom terminals, return `targetRef` from `onHandoff` and implement `onHandoffStatus` to return `'closed'` only after verifying that target has exited (`'unknown'` if unverifiable).

### Take over an order

**人工接管** (`shipbox daemon attach <id>`) stops the worker and lets you continue the same conversation with Claude Code, Codex, Pi, agy or local Amp. After a `command` or `amp-orb` run, Shipbox opens a fresh local conversation using the project's interactive tool or one it finds installed. Claude Code and Codex start with your own permission settings.

Close the interactive session before running `shipbox daemon run-acp <id> --handback`. To switch tools or models for that action alone, pass `--runner` or `--model`. Switching tools starts another conversation in the same worktree. Record decisions from the terminal on the order so the next tool can read them.

If [Rex](../packages/daemon/src/rex-live.ts) is installed, a window opens. Otherwise the console and the CLI show one command to run in any terminal on the computer that runs Shipbox. It works once. The order stays yours until that terminal session ends, and then you can hand it back. If you hand it back without running the command, the command stops working. Shipbox cannot type into your terminal, so new feedback waits in the console. Automatic wake-up and self-heal still need Rex.

### Replace the handoff window

Takeovers, requirement talks, feedback sent to an open session and self-heal all use one contract, [`HandoffHost`](../packages/daemon/src/handoff-window.ts). Rex implements it and is the default when it is installed. A host does four things:

| Operation | Purpose |
| :--- | :--- |
| `open` | Run the given command in a new window |
| `send` | Type one line into it and submit |
| `find`, `probe` | Tell whether it is still there |
| `focus` | Bring it to the front |

`list`, `read` and `close` are optional. Without `close`, a person closes the window before handing the order back. Without `list`, a new report never joins an open session. Without `read`, a self-heal session counts as busy until its reuse window ends.

- Give every window an ID that starts with `handoff:<host>:`. Shipbox stores it on the order.
- Answer `closed` only with proof. After `closed`, a worker can take the order back and its worktree can be removed. A failed check is `unknown`.
- Return `undefined` from `probe` for a reference that another program made. Shipbox treats it as `unknown`, so changing hosts never releases an order that is still held elsewhere.

Pass the host to `runShipboxDaemon({ handoffHost })`. There is no setting for it yet. Detached workers and CLI commands run in other processes and do not see an injected host. They keep the worktree, open no self-heal window and leave the check to the daemon. Stored columns, API paths and settings keep their `rex` names.

### Local logging example

Hooks are trusted code. Keep credentials and feedback text out of logs. Check [hook signatures](../packages/daemon/src/hooks.ts) and [execution overrides](../packages/daemon/src/execution.ts) before changing a runner or sending data to another service.

```js
export default {
  onFeedbackReceived({ dryRun }) {
    if (!dryRun) console.info('Shipbox received a report');
  },
};
```

## Optional worktree index

If a trusted project defines an `agent:find` package script, enable it by app ID in the worker machine's `~/.config/shipbox/daemon.json`. Add this key beside `repoPaths`. Use `true` to query only product code, a customer Git directory for additional references, or `false` to turn it off. An absent entry is off. These local settings do not enable automatic dispatch or shipping.

```json
{
  "agentFind": {
    "demo-web": true,
    "demo-west": "~/projects/workspace-west"
  }
}
```

After checkout setup, Shipbox runs `bun run agent:find --json [--route <page>] [--workspace <directory>] -- <search text>` in the order worktree. The search text combines the title, page label, latest reporter note and original message. Orders without a report use the triage summary. The widget keeps only a single `tab` query value that starts with a letter and consists of at most 64 ASCII letters, digits, underscores or hyphens. Historic reports without a saved tab remain usable.

The script writes one JSON object to stdout. `action` has an `id`, `label`, and arrays of `files` and `checks` with `path` and `line`. Optional `candidates` give other operation IDs. The optional `customer` object names the workspace through `title` and marks edited sources with `dirty`. Each `cases` entry provides its own `title`, customer-relative `path`, one-based `line` and an `evidence` array of source paths. The customer index owns discovery. Shipbox uses the returned file location directly. Only selected identifiers, titles, paths, lines and an uncommitted change flag enter the worker prompt. Leave raw customer data out of these fields. The worker can rerun the command with narrower terms or use `bun run agent:find --changed` to inspect its edits.

Missing scripts, failures and timeouts leave ordinary route and diagnostic hints available. A missing workspace directory allows product lookup alone. The separate project research hook still runs.

### Several customer workspaces for one product

Declare `{"id":"checkout","shipbox":{"requireCustomer":true}}` in the shared repository's `product.json`. Keep each customer's private Git checkout separate, with a root `customer.json` such as `{"id":"west","appId":"demo-west","product":"checkout","name":"West"}`. The product owns shared code. A customer's checkout owns its modules, tests, settings, evidence, release notes and adoption history.

Bind each app on the worker machine. The two entries in `repoPaths` deliberately select the same product. Do not add an app default to the product repository.

```json
{
  "repoPaths": { "demo-west": "~/projects/checkout", "demo-east": "~/projects/checkout" },
  "agentFind": {
    "demo-west": { "product": "checkout", "customer": "west", "workspace": "~/projects/west" },
    "demo-east": { "product": "checkout", "customer": "east", "workspace": "~/projects/east" }
  }
}
```

The worker checks the product checkout, registered order branch and feedback app IDs before sending context. The product script receives `--app <appId> --workspace <absolute directory>` and returns the current Git root as `metadata.root`. Its `customer` result includes the manifest fields `id`, `appId`, `product`, plus `workspace`, the customer name as `title` and the linked `cases` above. A missing binding or a mismatched result stops the worker. Shared checkouts do not inherit local environment files. Provision runtime secrets separately.

Optional `customer.modules` entries give an `id`, `title`, descriptor `path` and `line`, a customer-relative evidence path in `source`, a `missing` flag, and `files` and `checks` with paths and line numbers. The worker sees up to three module references. Module source code and evidence contents stay in the customer checkout. When the product defines `customer:modules`, workers can run `bun run customer:modules` from their product worktree to check edits in the paired customer worktree before committing.

Triage, requirement digests, research, checks and discussions run `bun --no-env-file run --silent agent:find --json --customer-only --app <appId> --workspace <directory> -- <search text>` in the bound product. It returns the same `customer` object without a product code scan. Only private references enter the prompt. Work on a code change uses the full index in the order worktree. The shared product binding disables inherited hooks and automatic Rex window routing so an older checkout or a different customer cannot supply evidence. Configure any needed bootstrap, generation and verification commands per app.

For paired lookups, the child process gets `SHIPBOX_APP_ID` and `SHIPBOX_CUSTOMER_WORKSPACE` for the checkout being searched. When a matching feedback record is available, `SHIPBOX_FEEDBACK_ID` holds its original ID. `SHIPBOX_SOURCE_IDS` lists the order ID and, for workers, the other feedback IDs checked against the same app, one per line. These are local reference keys. They grant no access and stay out of the reporter's search text.

Only a verified binding can supply the optional `customer.inquiries` array. Shipbox keeps up to six valid entries. Each entry has an `id` of 4–65 lowercase ASCII letters, digits, underscores or hyphens, a short Chinese `status` of up to 48 characters and a customer-relative Markdown location in `read`, such as `research/map/replay.md:21` (up to 200 characters). An optional `revision` contains 24 lowercase hexadecimal digits. Keep replies and other source material in the customer workspace. Shipbox drops extra fields.

The worker checks these matches at each lookup. When customer main advances, Shipbox takes the matches from the verified main checkout. Use the Git commit in the prompt to read each cited file with `git show <commit>:<path>` in the paired customer repository. The same path on the order branch may hold older evidence. The inquiry's optional `revision` describes its status separately.

The execution record keeps only a digest. Changes to matches or their cited files prompt the resumed worker to recheck earlier status. Unrelated commits stay silent. If Shipbox cannot verify main, it keeps the previous digest. An omitted result alone cannot establish withdrawal. This lookup never starts work, contacts a respondent or waits for a reply.

Every local order gets its own product branch and customer branch. Workers and handoffs reuse both checkouts. The worker receives the customer path in `SHIPBOX_CUSTOMER_WORKSPACE` and its application in `SHIPBOX_APP_ID`. Commit each change in its own tree. A runner without those local checkouts cannot take the order. Triage can still read the customer's research independently.

**Customer delivery.** Set the app's `perApp.<appId>.dispatch.shipCommand` to `bun run customer:adopt` and its `deploymentCheckCommand` to the absolute path of its own version probe. An app with both settings follows the global `dispatch.allowAutoShip` switch unless its own switch overrides it. The default is off. Commands and hooks stay local to the app.

An automatic delivery requires a new worker result for this order. Turning the switch on leaves existing manual reviews alone. Shipbox checks both Git revisions, runs the project's verification with the paired customer workspace, then checks the switch again before publication. Switching off stops a pending adoption. Once publication starts, Shipbox checks its receipt and finishes recording it. An automatic recovery can check an interrupted automatic adoption without repeating it. Page audience changes and terminal takeovers require a person to approve delivery.

The product must support these commands.

- `customer:check --app APP --workspace PAIR --customer-revision SHA` returns the manifest identity, source commit and a SHA-256 `runtimeRevision` of the exact files to install. The product decides which inputs it packages. A customer-only change with identical runtime inputs, such as a test edit, lands without deploying. A customer module or setting that changes the digest ships against the product commit observed in that installation. Shared code changes must fast-forward product main.
- `customer:adopt` takes the same arguments plus `--product-revision SHA --runtime-revision DIGEST`. It must publish the selected commits to any configured origins. Its JSON and the independent probe's JSON identify `appId`, `product`, `customerId`, `revision`, `customerRevision`, `runtimeRevision`, `releaseId` and nullable `previousReleaseId`. Release identifiers are SHA-256 digests. The probe receives `--app APP --workspace ROOT` for the original binding. It observes the running artifact even when later research has changed the customer's main branch.
- A busy installation may refuse before switching. After verifying the original artifact is still running, `customer:adopt` can exit 78 with separate stderr lines `SHIPBOX_ACTIVATION_BUSY` and `SHIPBOX_ACTIVATION_NOT_STARTED`. A single order can retry the same verified revisions with `--expected-release ID`. Check that ID under the switch lock. Automatic retries follow the recovery limit and the app switch. Select a manual batch again to rebuild and verify it. An interrupted activation with no such refusal only permits a status check.
- Undo calls `customer:rollback --app APP --workspace ROOT --expected-release ID` only for the order that delivered the current artifact. Restore the previous accepted package against a compatible database. Shipbox checks the result independently. Both Git histories keep their latest commits.

After a verified deployment with customer edits, Shipbox uses the customer commit for the feedback thread and links a release note only when the order added or modified one unambiguous `release-notes/*.json` in that checkout. The local delivery receipt records the product commit, customer commit, runtime digest and artifact ID.

Verify a trusted, committed checkout and its installed dependencies with an isolated inbox and temporary Git clones. Pick a query and route with known code, tests and customer cases. When the product provides a `customer:dispatch` package script, Shipbox checks its local configuration fragment against the supplied repositories and uses it for the test. The verification runs the local project setup and index, previews rejected deliveries, and never invokes an adoption script.

```sh
bun scripts/verify-customer-bindings.ts --query 'checkout totals' --route '/sales?tab=checkout' ~/projects/checkout ~/projects/west ~/projects/east
```
