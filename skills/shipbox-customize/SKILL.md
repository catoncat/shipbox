---
name: shipbox-customize
description: Customize Shipbox Daemon (@shipbox/daemon) locally without forking by configuring CLI AgentRunners (claude/codex/agy-acp/command), writing ~/.config/shipbox/hooks.ts lifecycle hooks, and installing macOS launchd or Linux systemd user services.
---

# Shipbox Local Customization Playbook

Use this skill when tailoring `shipboxd` to a developer's or team's local coding agent CLI, custom model/account router, notification channel, or deployment pipeline.

**Golden rule**: Customize via `~/.config/shipbox/daemon.json` and `~/.config/shipbox/hooks.ts` — never fork Shipbox core for personal workflows.

## Step 1: Choose Your Agent Runner & Triage Engine

By default, `shipboxd` starts **Safe by Default**:
- `mode: "notify"` (records incoming feedback as `needs_human`, does not modify code or deploy)
- `triage.engine: "heuristic"` (zero LLM calls)
- `dispatch.runner: "claude"`
- `dispatch.allowAutoShip: false`

Inspect or update local policy via CLI:

```bash
# View resolved policy
shipbox daemon policy --json

# Enable AI triage & autonomous bugfix with Claude Code
shipbox daemon policy \
  --mode acp-triage \
  --engine claude \
  --runner claude \
  --triage-model claude-haiku-4-5 \
  --worker-model claude-sonnet-4-6 \
  --auto-bugfix true

# Or use Codex CLI
shipbox daemon policy --engine codex --runner codex --triage-model gpt-5 --worker-model gpt-5

# Or plug in ANY custom agent CLI command
# Template placeholders supported: {{prompt}}, {{model}}, {{cwd}}, {{workOrderId}}
shipbox daemon policy \
  --engine command \
  --runner command \
  --runner-command 'my-agent run --cwd {{cwd}} --model {{model}} --prompt {{prompt}}'
```

## Step 2: Author `~/.config/shipbox/hooks.ts`

Bind a single TypeScript module for custom lifecycle behavior:

```bash
shipbox daemon policy --hooks-module ~/.config/shipbox/hooks.ts
```

Export a default object (or `hooks` named export) implementing any subset of `ShipboxDaemonHooks`:

```ts
import type { ShipboxDaemonHooks } from '@shipbox/daemon';

const hooks: ShipboxDaemonHooks = {
  // 1. Called on every incoming cloud SSE feedback event (e.g., Slack/Discord/webhook alerts)
  async onFeedbackReceived({ event }) {
    console.log(`[hook] received ${event.eventType} for ${event.appId}/${event.threadId}`);
  },

  // 2. Intercept or enrich triage before calling the LLM
  async beforeTriage({ event }) {
    // Return { skipTriage: true } to bypass LLM triage, or { promptAppend: '...' } to inject repo context
    if (event.appId === 'legacy-app') {
      return { promptAppend: 'Never modify database migrations without human review.' };
    }
  },

  // 3. Override triage route/track/skills after the LLM decides
  async afterTriage({ workOrder, verdict }) {
    if (verdict.route === 'auto_acp' && workOrder.title.toLowerCase().includes('billing')) {
      return { ...verdict, route: 'needs_human', reason: 'Billing changes require human approval' };
    }
  },

  // 4. Customize which SKILL.md files get injected into the worker prompt
  async selectSkills({ route, defaultSkills }) {
    return route === 'auto_acp' ? [...defaultSkills, 'my-team-verify-skill'] : defaultSkills;
  },

  // 5. Custom credential/profile/slot router (e.g., multi-account CLI wrapper or env vars)
  async resolveExecution({ model, appId }) {
    return {
      env: { MY_AGENT_PROFILE: appId === 'prod-web' ? 'work' : 'personal' },
      model,
    };
  },

  // 6. Custom interactive handoff (when clicking "Open in Terminal/IDE" or escalating)
  async onHandoff() {
    // Return { handled: true, targetRef: '...' } to handle handoff yourself
    return { handled: false };
  },

  // 7. Post-ship notification (Slack/Discord/changelog ping)
  async onShipped({ workOrder }) {
    console.log(`[hook] shipped ${workOrder.id} (${workOrder.title})`);
  },
};

export default hooks;
```

## Step 3: Per-Project Verification & Ship Commands

Bind each repository and optionally configure its verification/deploy commands in `~/.config/shipbox/daemon.json`:

```bash
shipbox daemon bind my-app /path/to/my-app
```

In `~/.config/shipbox/daemon.json`:

```json
{
  "perApp": {
    "my-app": {
      "verifyCommand": "bun test && bun run typecheck",
      "bootstrapCommand": "bun install --frozen-lockfile",
      "shipCommand": "scripts/deploy.sh",
      "dispatch": {
        "allowAutoShip": true
      }
    }
  }
}
```

## Step 4: Run as a Background Service

- **macOS (`launchd`)**:

```bash
shipbox daemon install-launchd
shipbox daemon status
```

- **Linux (`systemd --user`)**:

```bash
shipbox daemon install-launchd   # prints ready-to-save ~/.config/systemd/user/shipboxd.service unit
systemctl --user daemon-reload
systemctl --user enable --now shipboxd.service
```

To reload after editing `hooks.ts` or upgrading Shipbox without aborting running workers:

```bash
shipbox daemon restart
```
