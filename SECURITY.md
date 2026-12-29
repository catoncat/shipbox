# Security and data handling

## Report a vulnerability

Please use [GitHub private vulnerability reporting](https://github.com/catoncat/shipbox/security/advisories/new) for the current release line. Include the affected component and revision, impact and a minimal reproduction using synthetic data. Keep reports out of public issues. Omit tokens, private URLs, logs, screenshots, user messages and database files.

## Before collecting feedback

- The widget can send page content, screenshots, annotations, attachments, console and network diagnostics, original error messages and trimmed stacks. Values in those strings can include tokens and personal data. Grouping similar errors does not remove sensitive values from stored samples.
- Automatic browser error reporting defaults to on. Set `data-error-reporting="false"` to disable the beacon. Submitted feedback can still include sensitive evidence. Avoid logging secrets at the source and test the actual payload on representative pages before deployment.
- The public ingest key identifies an app. Use exact allowed origins, TLS and signed reporter assertions for access tied to a login. Derive identity and membership on the backend. Keep the reporter secret there. Review [the integration steps](skills/shipbox-integrate/SKILL.md).

## Protect stored data and automation

- Restrict the database, uploaded assets, CLI cache, worker logs, prompts, backups and dashboard notifications to authorized people. Set how long feedback stays and delete a person with [`shipbox data`](docs/getting-started.md#back-up-restore-and-delete). Copies you made yourself need their own practice. Use synthetic examples in shared reports.
- An inbox admin token can access multiple applications. Repository binding sets defaults. Verify the destination before using a token in a checkout. Keep credentials in a secret store or local `~/.config/shipbox/config.json` with mode `0600`. Registration JSON includes signing material.
- Keep the daemon control API on loopback. Local processes can perform real actions through it. Protect the workstation. Review hooks, commands and the configured provider before sharing data or enabling workers. Git worktrees share host access. Read [runner permissions](docs/hooks-and-runners.md).

## Before publishing a fork

Review the tracked tree, generated files, commit history, identities, branches, tags and hosted artifacts separately. A clean checkout cannot erase previous commits or pull request discussions. Revoke any exposed credentials before removing copies. When sharing a clean snapshot, retain licenses and contributor attribution.
