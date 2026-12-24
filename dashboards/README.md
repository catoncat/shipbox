# Built dashboards

**The files here are build output. Do not edit them: the next build overwrites them.** They are committed so that Shipbox works without a build step.

**这里是构建产物，不是源码，请勿直接修改。** 提交它们是为了装好 Shipbox 就能用，源码位置见下表。

| Built file | Source | Rebuild |
| --- | --- | --- |
| `web/` | [Web console](../integrations/web-console/README.md), code in [`src/`](../integrations/web-console/src) | `bun run build:web` |
| `shipbox-inbox.bar` | [Metrix.Bar dashboard](../integrations/metrix-bar), code in [`src/`](../integrations/metrix-bar/src) | `bun run build:bar` |

Commit the rebuilt files with their source. CI fails when they differ.

# Shipbox Inbox for Metrix.Bar

For a browser instead of the menu bar, use the [web console](../integrations/web-console/README.md).

[Download the dashboard](shipbox-inbox.bar) · [Source template](../integrations/metrix-bar/template.xml) · [Local API](../docs/api-reference.md) · [Metrix.Bar](https://metrix.bar)

## 在 Mac 上使用

1. 按[接入指南](../docs/getting-started.zh-CN.md)连接收件箱，在测试应用目录运行 `shipbox daemon run`。后台已运行时直接检查连接。
2. 访问 [本机健康检查](http://127.0.0.1:4195/api/health)，确认 `sseConnected` 为真。在 Metrix.Bar 中导入上面的原始 `.bar` 文件。保留默认地址 `http://127.0.0.1:4195`，无需填写管理令牌。
3. 提交一条模拟反馈，核对应用、标题和状态。可切换菜单栏计数、图标或摘要，关闭通知可避免在屏幕共享时展示提醒。

看板能回复用户、触发任务和发布。演示请连接独立测试环境。分享截图前检查反馈正文、附件、路径和账户信息。

## Install and verify

1. [Connect the inbox](../docs/getting-started.md) and run `shipbox daemon run` in the test app checkout if the service is stopped. Check `sseConnected` at [daemon health](http://127.0.0.1:4195/api/health).
2. Import the raw `shipbox-inbox.bar` file into Metrix.Bar. Keep the daemon URL on loopback. Port 4195 serves the local controls. Port 4190 serves the inbox. No inbox credential belongs in the dashboard.
3. Submit a synthetic report, select the correct app and compare its title and state with `shipbox daemon work-orders`. The dashboard also shows pending assistant findings, runtime errors, progress and costs. Replies, worker launches, policy changes and shipping have real effects.

The dashboard requests network access to the configured daemon and uses local storage, notifications and clipboard access. Keep it off shared displays when viewing private feedback. If the list is empty, check the active app and filters, the daemon URL and the event connection before starting any work.

## Maintain the example

Edit [the integration](../integrations/metrix-bar), then run `bun run build:bar` and `bun test packages/cli/test/metrix-bar-dashboard.test.ts`. Commit the regenerated file with its source. For an existing local installation, `bun run reload:bar` uses the Metrix.Bar Local API environment variables `METRIX_BAR_URL` and `METRIX_BAR_TOKEN`. Keep both outside the repository. Reload replaces the installed source. Preserve local edits first.

The dashboard is distributed under [AGPL-3.0-only](../LICENSE). Metrix.Bar is a separate third-party application.
