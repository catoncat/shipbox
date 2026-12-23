# Contributing to Shipbox

Thank you for your interest in contributing to Shipbox!

See the [architecture roadmap](docs/architecture-roadmap.md) for current goals and acceptance criteria.

## Principles

Shipbox follows a strict KISS + Unix-layered philosophy:
1. **Essential complexity only**: Keep `@shipbox/core`, `@shipbox/widget`, `@shipbox/server`, `@shipbox/cli`, and `@shipbox/daemon` minimal, composable, and zero-bloat (Bun + SQLite + local disk).
2. **Safe by Default**: Never flip autonomous mutation/shipping defaults on without explicit user opt-in.
3. **Extension over forks**: Custom agent CLIs, model routing, multi-account credential pools, and team-specific workflows belong in user-owned `~/.config/shipbox/hooks.ts`, `--runner`, or `SKILL.md` skills — not hardcoded into core.
4. **Dual-scope license cleanliness**: Changes in `packages/core/` and `packages/widget/` are licensed under **MIT**; changes in the rest of the repository are licensed under **AGPL-3.0-only**. Never copy AGPL code into `packages/core/` or `packages/widget/`.

## Local Development Setup

Requirements:
- [Bun](https://bun.sh) `1.5.0`, the version CI uses. Shipbox runs on `1.4` or newer, but on `1.4` two tests fail and the build changes `dashboards/shipbox-inbox.bar`.
- Git

```bash
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run lint
bun run build
bun run docs:check
bun test
bun run verify:state
```

Try the 30-second local demo:

```bash
bun run demo
```

## Verification Before Opening a PR

Run all repository gates locally:

```bash
bun run lint
bun run build
bun run docs:check
bun test
```

If you modified `packages/widget/src/capture.ts` or upgraded `modern-screenshot`, also run the headless Chrome capture verification:

```bash
bun run build:widget && bun run test:widget:chrome
```

If you modified `integrations/metrix-bar/`, regenerate `dashboards/shipbox-inbox.bar` via `bun run build:bar` and verify `bun test packages/cli/test/metrix-bar-dashboard.test.ts`.

## Pull Request Guidelines

- Follow Conventional Commits (e.g., `feat(daemon): ...`, `fix(widget): ...`, `docs: ...`).
- Keep files focused and single-responsibility (prefer under 450 lines).
- Never commit personal paths, private domains/IPs, tokens, `.env*`, or `*.db*` files.
- Update relevant documentation in `docs/` or `skills/` when changing public APIs, CLI flags, or hook contracts.

## Review public examples

Use fictitious data and reserved example domains. Check the diff for session exports, local paths, real customer text and generated bundles. Run `bun run docs:check` after changing routes, MCP schemas, a Skill or documentation. CI also rebuilds the dashboard to catch a stale download. Use `bun run verify:e2e` with Chrome installed for the full browser → inbox → MCP flow. Run in an isolated test environment.
