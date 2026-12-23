FROM oven/bun:1.2-alpine AS builder
WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/widget/package.json packages/widget/
COPY packages/server/package.json packages/server/
COPY packages/daemon/package.json packages/daemon/
COPY packages/cli/package.json packages/cli/
COPY integrations/metrix-bar/package.json integrations/metrix-bar/

RUN bun install --frozen-lockfile

COPY packages/core/src packages/core/src
COPY packages/widget/src packages/widget/src
COPY packages/widget/build.ts packages/widget/build.ts
COPY packages/server/src packages/server/src

RUN bun run build:widget

FROM oven/bun:1.2-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4190
ENV SHIPBOX_DATA_DIR=/data
ENV SHIPBOX_WIDGET_BUNDLE=/app/packages/widget/dist/widget.iife.js

COPY --from=builder /app/package.json /app/bun.lock ./
COPY --from=builder /app/packages/core/package.json packages/core/
COPY --from=builder /app/packages/server/package.json packages/server/
COPY --from=builder /app/packages/widget/package.json packages/widget/
COPY --from=builder /app/packages/daemon/package.json packages/daemon/
COPY --from=builder /app/packages/cli/package.json packages/cli/
COPY --from=builder /app/integrations/metrix-bar/package.json integrations/metrix-bar/

RUN bun install --frozen-lockfile --production

COPY --from=builder /app/packages/core/src packages/core/src
COPY --from=builder /app/packages/server/src packages/server/src
COPY --from=builder /app/packages/widget/dist packages/widget/dist

RUN mkdir -p /data && chown -R bun:bun /app /data
USER bun

EXPOSE 4190
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4190) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "run", "packages/server/src/main.ts"]
