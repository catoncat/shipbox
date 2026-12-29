# Built web console

**The files in `web/` are build output. Do not edit them: the next build overwrites them.** They are committed so that Shipbox works without a build step.

**`web/` 里是构建产物，不是源码，请勿直接修改。** 提交它们是为了装好 Shipbox 就能用。

The source is the [web console](../integrations/web-console/README.md). Rebuild it with `bun run build:web` and commit the result with its source. CI fails when they differ.
