# Contributing to Shipbox

Thank you for your interest in contributing to Shipbox!

See the [architecture roadmap](docs/architecture-roadmap.md) for current goals and acceptance criteria.

## Principles

Shipbox follows a strict KISS + Unix-layered philosophy:
1. **Essential complexity only**: Keep `@shipbox/core`, `@shipbox/widget`, `@shipbox/server`, `@shipbox/cli`, and `@shipbox/daemon` minimal, composable, and zero-bloat (Bun + SQLite + local disk).
2. **Safe by Default**: Never flip autonomous mutation/shipping defaults on without explicit user opt-in.
3. **Extension over forks**. Use [dispatch settings](docs/api-reference.md#tools-and-models) to route tools and models by stage. Custom agent CLIs, multi-account credential pools and team-specific workflows belong in user-owned `~/.config/shipbox/hooks.ts`, `--runner` or `SKILL.md` skills.
4. **Dual-scope license cleanliness**: Changes in `packages/core/` and `packages/widget/` are licensed under **MIT**; changes in the rest of the repository are licensed under **AGPL-3.0-only**. Never copy AGPL code into `packages/core/` or `packages/widget/`.

## Local Development Setup

Requirements:
- [Bun](https://bun.sh) `1.4` or newer. `bun install` adds the version CI uses, and `bun run` picks it up. Run tests with `bun run test`: a plain `bun test` uses your own Bun, and on `1.4` some tests fail.
- Git

```bash
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
```

To run daemon state checks before a branch push, enable the repository hooks with `git config core.hooksPath .githooks`. This also blocks direct pushes to `main`. The hook runs `bun run verify:state` once when you push `HEAD` and the update changes daemon code, shared code, state checks, or their dependencies. For new branches it compares against `origin/main`. If tracked inputs have uncommitted changes, the hook warns and skips the local check. CI always checks the merged revision on a pull request.

Try the 30-second local demo:

```bash
bun run demo
```

## Verification Before Opening a PR

Run the common checks locally.

```bash
bun run lint
bun run docs:check
bun run build
git diff --exit-code -- dashboards
bun run verify:state
bun run test
```

CI requires Chrome when you change widget code, build inputs, the capture script, or the [CI workflow](.github/workflows/ci.yml). For shared code, CI checks whether the rebuilt `dashboards/web/widget.js` changed. The web build copies the same bundle that Chrome loads. Run `bun run test:widget:chrome` after the build for those changes. The script checks the widget’s own screenshot crops on local sample pages. It discards the images after checking the pixels.

If you changed `scripts/install.sh`, the background service or the upgrade, run `bun run verify:install`. It builds packages of your code, installs one as a real service under another name, upgrades it and forces two failed upgrades. It takes about four minutes. On Linux it needs a user without Shipbox data.

## Release a version

1. Set the new version in `package.json` and in every `package.json` under `packages/` and `integrations/`, and run `bun install`.
2. Describe what changed for users in `CHANGELOG.md` and replace `unreleased` with the date.
3. Commit, then run `bun run verify:install` on a Mac. It takes about four minutes and leaves a running Shipbox alone. No other step tests the installation on macOS, so do not tag a version that fails here.
4. Push the commit, then a tag such as `v0.6.0`. The [release workflow](.github/workflows/release.yml) tests the installation on Linux, then publishes the package and the inbox image.

Only add tables and columns to a database. An upgrade that fails starts the old version on the changed data.

## Pull Request Guidelines

- Follow Conventional Commits (e.g., `feat(daemon): ...`, `fix(widget): ...`, `docs: ...`).
- Keep files focused and single-responsibility (prefer under 450 lines).
- Never commit personal paths, private domains/IPs, tokens, `.env*`, or `*.db*` files.
- Update relevant documentation in `docs/` or `skills/` when changing public APIs, CLI flags, or hook contracts.

## Review public examples

Use fictitious data and reserved example domains. Check the diff for session exports, local paths, real customer text and generated bundles. Run `bun run docs:check` after changing routes, MCP schemas, a Skill or documentation. CI also rebuilds the dashboard to catch a stale download. Use `bun run verify:e2e` with Chrome installed for the full browser → inbox → MCP flow. Run in an isolated test environment.
