---
name: shipbox-integrate
description: Connect a web application to Shipbox, embed the widget, sign reporter identity, verify team visibility and configure the local MCP client.
---

# Integrate a web app

## Bind a test project

Inspect existing bindings, the host login flow, allowed origins and the deployment prefix. Verify that the configured inbox belongs to the intended operator before sending credentials. For a new deployment use [shipbox-selfhost](../shipbox-selfhost/SKILL.md). Keep admin access in a trusted local process. A person can do this section and the next on the [setup page](../../docs/getting-started.md#2-finish-the-setup-on-the-page). `shipbox doctor --json` lists what is still missing.

From the target repository, substitute the approved app ID, inbox and complete list of allowed origins. Registration updates existing records. Preserve other origins when updating one.

```sh
shipbox init --app demo-web --inbox https://inbox.example.com
shipbox feedback register-app demo-web --name 'Demo Web' \
  --origin https://app.example.com --json | jq -er '.app.ingestKey'
```

Full registration JSON contains the reporter secret. For authenticated deployments provision it directly into the backend secret store in a private environment. Never paste it into a prompt, browser bundle, log or `.shipbox.json`. Keep private hostnames out of public project files. Inspect the changes made by `init` before committing.

## Mount once

Use the public ingest key returned above for `INGEST_KEY`. The script infers the inbox prefix from its URL. Set `data-endpoint` if serving the script from another location.

```html
<script defer src="https://inbox.example.com/widget.js"
  data-app="demo-web" data-key="INGEST_KEY" data-mode="pill"
  data-locale="auto" data-error-reporting="false"></script>
```

For custom host entries use `data-mode="menu"` and expose two separate entries: `window.ShipboxFeedback.open('history')` (showing `unreadCount`) for viewing submitted feedback and `window.ShipboxFeedback.open('mark')` (showing `cartCount`) for annotating the page in view. The API also exposes `openRequirements()`, `openThread(id)` and `subscribe(listener)`. See [theming](../../docs/widget-theming.md). Error beacons default to on when the attribute is omitted. Evaluate original error text, screenshots and diagnostics with the app owner before enabling collection.

## Sign identity on the backend

Use a verified session and server-controlled membership. This example grants access to managed groups. `memberOf` describes the reporter's own membership. `viewScope` and `groups` control what they may read. Treat `all` as privileged. Never authorize from browser `setContext` values.

```ts
import { signReporterAssertion } from '@shipbox/core';

const assertion = signReporterAssertion(process.env.SHIPBOX_REPORTER_SECRET!, {
  appId: 'demo-web', sub: String(session.userId),
  memberOf: session.groupIds,
  viewScope: session.managedGroupIds.length ? 'group' : 'self',
  groups: session.managedGroupIds, ttlSeconds: 3600,
});
```

Return the assertion only to its user. After mount call `window.ShipboxFeedback.setReporterAssertion(assertion)`. Refresh before expiry and clear it on logout. Require assertions on the inbox only after checking supported clients. For backend errors use `signServerErrorAuth` over the exact request bytes and send `X-Shipbox-Server-Auth` on `POST /v1/errors` with `source: "backend"`.

Use the existing widget on both pages. Routes and selected tabs are captured automatically. Optional context.extra labels pageKey, pageVersion, pageState (original, trial, available or default) and pageScene use short product identifiers without personal data. Check the original URL after switching before submission. Preserve normal audience controls and incident handling. Scope decisions require explicit operator approval.

## Verify the workflow

1. Submit a synthetic annotated report. Inspect it with `shipbox feedback list --app demo-web` and `shipbox feedback get <id>` in a private terminal. Review which data left the page.
2. Check a test reply in the reporter's history. Switch accounts and verify that an unrelated account cannot see the thread or assets. Check a permitted team member separately.
3. Configure [MCP over stdio](../../docs/getting-started.md#inspect-a-report) in the target workspace. Verify `feedback_list` returns the intended app. Use `feedback_reply` only for an approved user-facing reply.
4. If adding an assistant entry point, distinguish an approved delegated submission from an unsolicited observation. Follow [the confirmation flow](../../docs/api-reference.md#from-a-report-to-a-work-order). Report the tested roles and any gaps without copying private feedback.
