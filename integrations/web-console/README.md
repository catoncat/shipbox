# Web console

A browser console for a running `shipboxd`. The first page starts with what needs you: one card per question, with answers you can tap. Orders that stopped for the same reason share a card. Below it are the orders the AI is working on, the ones waiting for a customer and the finished ones.

An order is one conversation from the report to the result. Whatever you write in it reaches the AI: a correction, more details, or that a finished change is wrong. **Ideas** are kept apart. You can talk one through with the AI, which only reads the code, and nothing starts until you press **Start**. Select several orders and ideas to combine them into one order.

**Flow** controls which steps run automatically. **Tools and models** controls which agent handles each step.

Open <http://127.0.0.1:4195/console/> while the daemon runs. There is nothing to install: the built page is in `dashboards/web/` and the daemon serves it.

Without an inbox or a project it opens the setup instead. See [getting started](../../docs/getting-started.md#2-finish-the-setup-on-the-page). The setup changes folders and keys, so it works only on the computer that runs Shipbox.

The page has no rights of its own. It calls the same [daemon control API](../../docs/api-reference.md) as every other console, and the daemon only listens on `127.0.0.1`.

## Tools and models

Open **Tools and models** (`#/models`) in the main navigation. Choose all projects or a single project. Set a default tool, then choose another tool or model for any of the seven roles. You can mix tools for triage, investigation, bug fixes, improvements, review, light work and heavy work. Clear a project override to follow the global choice again.

Save the combination as a named preset. Preview it, change individual rows and save it under a new name to keep the original. Apply all the choices in one step when ready. Global and project presets are [stored separately](../../docs/api-reference.md#tools-and-models). Saving a preset leaves the active selection unchanged.

For just one start or handback, choose **Switch tool or model** on the order. That choice leaves the defaults and presets unchanged.

## Language and currency

The page follows the language of the browser: Chinese for any `zh` locale, English otherwise. Costs show in yuan with Chinese and in US dollars with English. Change either one in the connection menu at the bottom of the sidebar. The choice is kept per browser. Shipbox stores costs in yuan and converts them with `usdToCny` from `~/.config/shipbox/config.json`.

The language that agents use for titles and questions is a separate setting, [`dispatch.language`](../../docs/hooks-and-runners.md#the-language-an-agent-writes-in).

## Install it as an app

Chrome and Edge offer **Install app** in the connection menu at the bottom of the sidebar. In Safari on a Mac, choose File › Add to Dock. The app has its own window, and its icon shows how many orders wait for an answer.

The page opens even while Shipbox is stopped and shows how to start it. Only the files of the page are kept in the browser. Orders are never stored there. When console feedback is enabled, the cached page contains the inbox address and ingest key, and feedback drafts stay in browser storage.

## Open it on your phone

The daemon accepts connections from its own computer only. [Tailscale Serve](https://tailscale.com/kb/1312/serve) can pass it requests from your other devices, with HTTPS and the login of the visitor.

1. Add your Tailscale login to `~/.config/shipbox/daemon.json`: `"remoteUsers": ["you@example.com"]`. Until then the daemon refuses every request from another device.
2. Run `tailscale serve --bg --https=8447 http://127.0.0.1:4195`.
3. Open `https://<computer>.<tailnet>.ts.net:8447/console/` on the phone. In Safari, choose Share › Add to Home Screen.

A listed login can do everything on the page except change commands and paths, which stay with the computer that runs Shipbox. It can still start AI work and ship, so list only yourself. Devices with a tag have no login and are refused.

To allow only some devices of a login, add `"remoteDevices"` with every Tailscale address of each device, both IPv4 and IPv6. `tailscale status --json` lists them.

## Send feedback from the console

Console feedback is off by default. To enable it, add `"consoleFeedback": true` to `~/.config/shipbox/daemon.json` and restart Shipbox. To turn it off again, remove the setting or set it to `false` and restart; the inbox app and browser drafts remain. The daemon then registers a `shipbox-console` app in your configured inbox, serves the widget from `/console/widget.js`, and injects its settings into the console page. Feedback goes to your own inbox; bind the Shipbox repository to `shipbox-console` if AI should work on it. Without a repository binding, configured model triage can still process the feedback and incur model cost, with screenshots included by default; use the app's policy to turn that off if you do not want it.

The sidebar (or the message button in the phone header) has **Feedback**: *Mark up this page* annotates the console page, and *Feedback history* shows feedback and replies from every browser that opens this console. Feedback sent before histories were shared is under **Team**. Screenshots can include orders, costs and other console data, so review what you attach. Error beacons stay off. Unsent drafts stay in the browser where you wrote them.

The inbox URL and admin token stay in your local Shipbox config; the built page has no private host or key. The daemon allows only the configured inbox origin for API calls and images, and if the inbox is unreachable the console keeps working without the widget.

## Develop

```bash
bun run --cwd integrations/web-console dev   # http://127.0.0.1:5191, proxies /api to the daemon
bun run build:web                            # writes dashboards/web/, commit it with the source
```

Set `SHIPBOX_DAEMON_URL` to use a daemon on another port. The stack is Solid 2 with Vite+.

| File | Purpose |
| --- | --- |
| `src/api.ts` | HTTP requests |
| `src/adapt.ts` | Turns daemon facts into the states on the page |
| `src/words.ts` | Names every daemon code on the page |
| `src/answers.ts` | The answers you can tap when an order needs you |
| `src/merge-logic.ts` | Which order stays when you combine several |
| `src/lang.ts` | Picks language and currency, translates and formats |
| `src/en.ts`, `src/en-system.ts` | English for the page and for stored daemon texts, checked by `bun run lint` |
| `GLOSSARY.md` | One term per concept, checked by `bun run lint` |
| `src/rules.ts` | Converts between the flow chart and `daemon.json` |
| `src/state.tsx` | One shared poll, the open order and the actions |
| `src/pwa.ts` | Offers a new version, matches the title bar to the page |
| `src/feedback.ts` | Opens the Shipbox feedback widget mounted by the daemon |
| `public/sw.js` | Opens the page while the daemon is stopped |

The daemon decides which actions are allowed. The page reads them from `availableActions` and never repeats those rules.
