# Agent Runners & Lifecycle Hooks (`@shipbox/daemon`)

`shipboxd` is designed so you never need to fork Shipbox to adapt it to your coding agent, multi-account setup, model router, or notification pipeline.

## Safe-by-Default Policy

When `~/.config/shipbox/daemon.json` is empty or missing, `shipboxd` starts safely:

```json
{
  "mode": "notify",
  "httpPort": 4195,
  "autoWakeRex": false,
  "triage": {
    "enabled": true,
    "engine": "heuristic",
    "model": "",
    "autoCloseNoise": false,
    "autoReplyNeedsInfo": false,
    "autoRunBugfix": false,
    "autonomousDefault": false
  },
  "dispatch": {
    "runner": "claude",
    "maxConcurrentWorkers": 3,
    "allowAutoShip": false,
    "highRiskReview": true,
    "injectSkillsByRoute": {
      "auto_acp": [],
      "escalate_rex": [],
      "append_rex": [],
      "needs_human": []
    }
  }
}
```

Switch to autonomous triage & fixes explicitly when ready:

```bash
shipbox daemon policy \
  --mode acp-triage \
  --engine claude \
  --runner claude \
  --triage-model claude-haiku-4-5 \
  --worker-model claude-sonnet-4-6 \
  --auto-bugfix true
```

---

## Built-in Agent Runners

Set `triage.engine` (`heuristic | claude | codex | agy-acp | command`) and `dispatch.runner` (`claude | codex | agy-acp | command | amp-orb`):

| Runner | Binary / Invocation | Notes |
| :--- | :--- | :--- |
| `claude` | `claude -p <prompt> --permission-mode bypassPermissions --output-format text [--model <model>]` | Default worker runner for Claude Code CLI |
| `codex` | `codex exec --full-auto [--model <model>] <prompt>` | OpenAI Codex CLI |
| `agy-acp` | `agy acp --disable-telemetry` (JSON-RPC 2.0 over stdio) | Persistent streaming ACP session with soft-failure detection & live progress |
| `amp-orb` | `amp -ox --stream-json --no-archive-after-execute [--model <provider/name>]` | Runs the fix in an [Amp orb](https://ampcode.com/docs/orbs) of the Amp project matching the repo's Git remote. The orb pushes its commits to the work order branch; the daemon fetches it into the worktree and verifies, ships, and bills it (by Amp thread ID) like any other worker. Models without a `/` fall back to `anthropic/claude-opus-5-5`. Pick it per app with `dispatch.runner`, or per work order with `POST /api/work-orders/:id/run-acp {"runner":"amp-orb"}` or `shipbox daemon run-acp <id> --runner amp-orb`. |
| `command` | Custom shell template via `dispatch.runnerCommand` / `--runner-command` | Supports `{{prompt}}`, `{{model}}`, `{{cwd}}`, `{{workOrderId}}` placeholders |

Example custom runner command:

```bash
shipbox daemon policy \
  --engine command \
  --runner command \
  --runner-command 'my-agent --dir {{cwd}} --model {{model}} --task {{prompt}}'
```

---

## Single-File Lifecycle Hooks (`~/.config/shipbox/hooks.ts`)

Register a local TypeScript or JavaScript module:

```bash
shipbox daemon policy --hooks-module ~/.config/shipbox/hooks.ts
```

Or set `"hooksModule": "~/.config/shipbox/hooks.ts"` in `~/.config/shipbox/daemon.json`.

### Hook Reference (`ShipboxDaemonHooks`)

All 7 hooks are optional. Any hook you omit falls back cleanly to built-in behavior.

| Hook | Triggered When | Return Value |
| :--- | :--- | :--- |
| `onFeedbackReceived(ctx)` | Cloud SSE delivers a feedback/error event | `void` (ideal for Slack/Discord/desktop alerts) |
| `beforeTriage(ctx)` | Before LLM triage runs | `{ skipTriage?: boolean; promptAppend?: string; model?: string; verdict?: AcpTriageVerdict } \| void` |
| `afterTriage(ctx)` | After LLM triage returns a verdict | `AcpTriageVerdict \| null \| void` (override route, track, reason, skills) |
| `selectSkills(ctx)` | Before building the worker/handoff prompt | `readonly string[] \| void` (receives `{ event, route, track, verdict, policy, defaultSkills, availableSkillIds }`) |
| `resolveExecution(ctx)` | Before spawning a triage/worker/handoff process | `ExecutionOverride \| ResolvedExecution \| null \| void` (`bin`, `env`, `model`, `slot`, `launcherPath`, `exhausted`, `exhaustedReason`) |
| `onHandoff(ctx)` | User requests interactive terminal handoff | `{ handled: boolean; targetRef?: string \| null; message?: string } \| null \| void` |
| `onShipped(ctx)` | After a work order merges and ships | `void` (receives `{ workOrder, policy, dryRun }`) |

### Example: Custom Multi-Account / Credential Router + Slack Alert

```ts
import type { ShipboxDaemonHooks } from '@shipbox/daemon';

const hooks: ShipboxDaemonHooks = {
  async onFeedbackReceived({ event }) {
    if (!process.env.SLACK_WEBHOOK_URL) return;
    await fetch(process.env.SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `[Shipbox] ${event.appId}: ${event.payload.title ?? event.threadId}`,
      }),
    });
  },

  async resolveExecution({ purpose, model, appId }) {
    // Route production apps to a dedicated profile or API key
    if (purpose === 'worker' && appId === 'prod-web') {
      return {
        model: model || 'claude-opus-4-6',
        env: { ANTHROPIC_API_KEY: process.env.PROD_ANTHROPIC_KEY ?? '' },
      };
    }
    return { model };
  },

  async onShipped({ workOrder }) {
    console.log(`Shipped ${workOrder.id} (${workOrder.title})`);
  },
};

export default hooks;
```
