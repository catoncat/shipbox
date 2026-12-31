---
name: shipbox-customize
description: Configure Shipbox daemon policy, project bindings, worker models and local hooks. Use when connecting or changing automation for a repository.
---

# Configure a Shipbox worker

## Establish the scope

Read the target repository's `.shipbox.json` and verify its inbox URL before using admin credentials. Inspect `shipbox daemon status` and `shipbox daemon policy --app demo-web --json` privately, substituting the actual app ID. Preserve existing settings and identify any inherited automation. A global policy update affects other apps.

For a fresh setup, run these from the target checkout with the inbox environment available.

```sh
shipbox daemon bind-repo demo-web "$PWD"
shipbox daemon policy --app demo-web --json
shipbox daemon run --app demo-web
```

Avoid a second daemon on an occupied port. Default mode is `notify` with heuristic triage and automatic fixes and shipping disabled. Check `GET /api/health` at `http://127.0.0.1:4195`, then submit one synthetic report and look for its work order with `shipbox daemon work-orders --app demo-web`.

## Choose tools and models

Use **Tools and models** (`#/models`) in the console to change the default tool and individual stages. Preview a preset, adjust specific stages, then apply the changes together. Save a copy under another name to keep both. [Global and project presets](../../docs/api-reference.md#tools-and-models) live separately in `modelPresets`. Editing them alone leaves active `dispatch` settings unchanged.

For a single start or handback, pass `--runner` and optionally `--model` to `shipbox daemon run-acp <id>`. This leaves project settings alone. `amp` uses the local worktree and the Amp service. The existing `amp-orb` runner works remotely and cannot take over that checkout.

## Configure only the requested automation

Model calls can send feedback, screenshots and source code to a provider. Confirm the intended provider, spend, allowed projects and whether the agent can reply, edit or deploy. A worktree shares host credentials and is not a sandbox. Review repository scripts, ignored-file links and runner permissions before allowing writes.

For a new test app with approved model triage, this example uses an installed Codex CLI. Check the effective per-app policy again after changing it.

```sh
shipbox daemon policy --app demo-web --mode acp-triage \
  --engine runner --runner codex --include-screenshot false \
  --auto-bugfix false --auto-ship false --auto-reply false --auto-close-noise false
```

- `--engine` selects the triage mechanism. `--runner` selects the default agent. Check `dispatch.modelRoutes` for stages that override that choice. See [runner contracts and hook signatures](../../docs/hooks-and-runners.md). Select installed models with `--triage-model` and `--worker-model`. Economy and heavy overrides apply to selected work orders.
- Start a single authorized worker with `shipbox daemon run-acp <id>`. If a human has taken over, close the interactive session before using `--handback`. Never force a second owner.
- Check the candidate diff, project verification and the delivery receipt. Only `resolutionKind=deployed` confirms deployment. A screenshot is supporting evidence. Never enable auto-ship just to test connectivity.
- `--auto-recover true` retries, rebuilds and ships stopped orders without asking. Enable it only when the user wants unattended delivery, and explain [its limits and side effects](../../docs/auto-recovery.md). Leave `selfHeal.autoRepair` off unless the user asks for Shipbox to change its own code.
- `--auto-check true` lets an agent decide whether findings, captured errors and parked orders are real, and start or close them without asking. It needs `--mode acp-triage`. Explain [its limits and side effects](../../docs/auto-check.md) before enabling it.
- For a service installation, store inbox credentials privately in `~/.config/shipbox/config.json` with mode `0600`. Without an inbox the daemon serves only its setup page. Preview `shipbox daemon install --dry-run`. It creates a LaunchAgent on macOS and a systemd user service on Linux, with the `PATH` of the installing shell. For a managed restart use `shipbox daemon restart --drain` and verify the stream and active workers afterward. `shipbox doctor` checks the daemon, inbox, agent and projects together.

Report the app, effective policy, observed test result and any work still awaiting approval. Omit private paths, account identifiers, prompts and credentials. Follow the work in the [web console](../../integrations/web-console/README.md).
