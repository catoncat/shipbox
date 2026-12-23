# Licensing

Shipbox uses a **dual-scope licensing** model so commercial and closed-source web applications can embed the browser widget and shared SDK with zero copyleft friction, while the self-hosted inbox server, daemon, CLI, and integrations remain open under AGPL-3.0.

## License by Directory

| Path | Package | License | Why |
| :--- | :--- | :--- | :--- |
| `packages/core/` | `@shipbox/core` | **MIT** ([LICENSE](packages/core/LICENSE)) | Shared types, validation, reporter HMAC assertion signing, cost accounting, and release-note utilities embedded in host apps. |
| `packages/widget/` | `@shipbox/widget` | **MIT** ([LICENSE](packages/widget/LICENSE)) | Browser `<script>` / Shadow DOM feedback & error-beacon widget embedded directly in commercial web frontends. |
| `packages/server/` | `@shipbox/server` | **AGPL-3.0-only** ([LICENSE](LICENSE)) | Self-hosted Hono + SQLite inbox API & SSE event stream. |
| `packages/daemon/` | `@shipbox/daemon` | **AGPL-3.0-only** ([LICENSE](LICENSE)) | Local `shipboxd` SSE consumer, triage engine, isolated git-worktree worker runner, and loopback HTTP control API. |
| `packages/cli/` | `@shipbox/cli` | **AGPL-3.0-only** ([LICENSE](LICENSE)) | `shipbox` and `dev-cost` CLIs plus the local MCP stdio server. |
| `integrations/metrix-bar/` | `@shipbox/metrix-bar` | **AGPL-3.0-only** ([LICENSE](LICENSE)) | Optional macOS menu bar & notch console for Metrix.Bar. |
| `skills/`, `docs/`, `scripts/` | Repository root | **AGPL-3.0-only** ([LICENSE](LICENSE)) | Built-in Agent Skills, deployment helpers, and documentation. |

## Practical Summary

- **Embedding Shipbox in your commercial web app**: You may embed `@shipbox/widget` (`widget.iife.js`) and import `@shipbox/core` (e.g., to sign `X-Shipbox-Assertion` tokens on your backend) under the **MIT License**. Embedding the widget or calling the Shipbox HTTP API over the network does **not** trigger AGPL copyleft obligations on your application.
- **Self-hosting `@shipbox/server` unmodified**: Free for personal or commercial use.
- **Modifying `@shipbox/server`, `@shipbox/daemon`, or `@shipbox/cli` and offering it over a network**: Under AGPL-3.0, you must make the Corresponding Source of your modified Shipbox components available under AGPL-3.0.
- **Writing local `~/.config/shipbox/hooks.ts` or custom Agent Skills**: Private local hooks and agent skills that you run on your own machine for your own workflow do not require distribution.
