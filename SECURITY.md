# Security Policy

## Supported Versions

Only the latest minor release of Shipbox (`0.5.x`) receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
- Open `https://github.com/catoncat/shipbox/security/advisories/new`

Include:
- Affected component (`@shipbox/widget`, `@shipbox/server`, `@shipbox/daemon`, or `@shipbox/cli`)
- Steps to reproduce or minimal proof-of-concept
- Potential impact (e.g., auth bypass, XSS, SSRF, arbitrary command execution, credential leak)

We aim to acknowledge reports within 72 hours and coordinate disclosure once a fix is released.

## Security Model Highlights

- **Widget (`@shipbox/widget`)**: Redacts sensitive query parameters (`token`, `secret`, `password`, `apikey`, etc.), auth headers, emails, JWTs, API keys, and phone numbers before sending diagnostics or error beacons. Runs inside Shadow DOM and never embeds admin tokens in the browser.
- **Server (`@shipbox/server`)**: Enforces strict Origin allowlists (`allowedOrigins`) on public ingest routes, rate limits ingest/error endpoints, verifies `HMAC-SHA256` signed reporter assertions (`X-Shipbox-Assertion`, `sba1.`) and server error signatures (`sbs1.`), and validates image/attachment magic bytes before persisting to disk.
- **Daemon (`@shipbox/daemon`)**: Ships **Safe by Default** (`mode: "notify"`, `allowAutoShip: false`, `autoRunBugfix: false`). Its local HTTP control API binds strictly to `127.0.0.1` and enforces loopback same-origin CSRF checks on all mutations. Never expose `127.0.0.1:4195` to an untrusted network.
- **Credentials**: Global configuration (`~/.config/shipbox/config.json`) is written with `0600` permissions; `.shipbox.json` committed to project repos must never contain `adminToken`, `ingestKey`, or `reporterSecret`.
