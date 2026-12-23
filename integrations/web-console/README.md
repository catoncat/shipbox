# Web console

A browser console for a running `shipboxd`. It shows where every order is in the pipeline, what stopped and why, and resumes stopped orders together. Requirements wait there for your decision. The flow chart shows each step with its settings.

Open <http://127.0.0.1:4195/console/> while the daemon runs. There is nothing to install: the built page is in `dashboards/web/` and the daemon serves it.

The page has no rights of its own. It calls the same [daemon control API](../../docs/api-reference.md) as every other console, and the daemon only listens on `127.0.0.1`.

## Develop

```bash
bun run --cwd integrations/web-console dev   # http://127.0.0.1:5191, proxies /api to the daemon
bun run build:web                            # writes dashboards/web/, commit it with the source
```

Set `SHIPBOX_DAEMON_URL` to use a daemon on another port. The stack is Solid 2 with Vite+.

| File | Purpose |
| --- | --- |
| `src/api.ts` | HTTP requests |
| `src/adapt.ts` | Turns daemon facts into the words and states on the page |
| `src/rules.ts` | Converts between the flow chart and `daemon.json` |
| `src/state.tsx` | One shared poll, the open order and the actions |

The daemon decides which actions are allowed. The page reads them from `availableActions` and never repeats those rules.
