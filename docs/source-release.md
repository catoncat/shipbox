# Release Shipbox from source

Use this procedure for a daemon installed from Git. For a packaged installation, use `shipbox upgrade`.

## Move an existing source installation

1. Check `shipbox daemon status --json`. Wait for `health.activeWorkers` to be empty and `health.sseConnected` to be true. Check the service definition and the `shipbox` and `dev-cost` commands in `~/.local/bin`. All three must use the same source checkout.
2. Keep the old checkout intact. Start in a separate worktree based on `origin/main` and run the [release checks](../AGENTS.md#verification-commands). Set `git config core.hooksPath .githooks`. If you host an inbox, set `git config shipbox.inboxHost <ssh-host>` in the publishing repository. The host needs `flock` and write access to `/opt/shipbox-inbox`.
3. Run `bun scripts/ship.ts --migrate-from /absolute/path/to/old/checkout` from the checked worktree. This command publishes to `main`. It installs each release under `~/.local/share/shipbox/source/versions/<commit>` and points the service and local commands at `source/current`.
4. Run `shipbox daemon status --json`. Check `health.runtimeRevision` against `git rev-parse HEAD`. Confirm that the event stream has reconnected and that queued work has an owner.
5. For a project that develops Shipbox itself, keep `repoPaths` on the development repository. Set its `dispatch.shipCommand` to `bun scripts/ship.ts`. Set `dispatch.deploymentCheckCommand` to the absolute path of `~/.local/share/shipbox/source/current/scripts/probe-release.ts`. Run that executable directly. A healthy full release prints one commit ID.

## Publish the next change

Run `bun scripts/ship.ts` from the clean, checked worktree. The command locks the local installation and the configured inbox. It stops if the running revision or target differs from the installation. A delayed retry can report an existing release when the newer version still contains the change.

Use `bun scripts/ship.ts --daemon-only` to keep the hosted inbox and widget pinned. The full release probe cannot confirm a daemon-only update. Run a full release when you want all targets to catch up.

## Check a failed release

Read the last `SHIPBOX_RELEASE_FAILED` record. Compare its `head` with `git ls-remote origin refs/heads/main`. Check the [delivery record](auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails) before retrying. Keep any local repair intact. A failed activation can leave the hosted assets ahead of the restored daemon.

A checked local repair can advance the installation's private `runtime` branch. Publication stops until the release includes that commit. From a review branch, fetch it with `git fetch ~/.local/share/shipbox/source/current refs/heads/runtime` and inspect `FETCH_HEAD`. Include the approved commit in the publishing branch and rerun the release checks. Keep the installed checkout intact.

If `main` has advanced, run the checks on its current revision. Release that revision only if it is authorized. Verify each affected order against the running revision. A reverted or overwritten change needs another decision.

On macOS, run `bun scripts/verify-source-release.ts` to exercise migration, a delayed retry, and rollback with a disposable Git remote, inbox, home directory, and LaunchAgent.
