# The feedback inbox. The order-processing daemon needs your code and agents, so it is installed on your computer instead.
FROM --platform=$BUILDPLATFORM oven/bun:1.5.0 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile && bun run build:widget && bun scripts/build-release.ts --stage /release \
  && rm -rf /release/packages/cli /release/packages/daemon /release/dashboards && mkdir /data

FROM oven/bun:1.5.0-slim
WORKDIR /app
COPY --from=build /release .
COPY --from=build --chown=bun:bun /data /data
USER bun
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4190 SHIPBOX_DATA_DIR=/data
VOLUME /data
EXPOSE 4190
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=1s \
  CMD ["bun", "-e", "process.exit((await fetch(`http://127.0.0.1:${process.env.PORT}/health`)).ok ? 0 : 1)"]
CMD ["bun", "packages/server/src/main.ts"]
