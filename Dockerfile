# The v2 relay, with the phone app built in. Deployed to Fly.io (fly.toml);
# runs anywhere that gives it a writable /data.

# --- Build: install everything, build the phone app -------------------------
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/agents/package.json packages/agents/
COPY packages/server/package.json packages/server/
COPY packages/relay/package.json packages/relay/
COPY packages/daemon/package.json packages/daemon/
COPY packages/web/package.json packages/web/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/protocol packages/protocol
COPY packages/web packages/web
RUN npm run build -w @relay/web

# --- Run: only the relay's production dependencies ---------------------------
FROM node:24-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    RELAY_DATA_DIR=/data \
    RELAY_WEB_DIST=/app/packages/web/dist \
    TRUST_PROXY=1
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/agents/package.json packages/agents/
COPY packages/server/package.json packages/server/
COPY packages/relay/package.json packages/relay/
COPY packages/daemon/package.json packages/daemon/
COPY packages/web/package.json packages/web/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @relay/protocol -w @relay/relay \
 && npm cache clean --force
COPY tsconfig.base.json ./
COPY packages/protocol packages/protocol
COPY packages/relay/src packages/relay/src
COPY packages/relay/migrations packages/relay/migrations
COPY packages/relay/tsconfig.json packages/relay/
COPY --from=build /app/packages/web/dist packages/web/dist
COPY scripts/relay-entrypoint.sh /usr/local/bin/relay-entrypoint
EXPOSE 8080
# The entrypoint makes /data (a Fly volume, owned by root) writable for the
# unprivileged `node` user, then runs the relay as that user.
ENTRYPOINT ["relay-entrypoint"]
CMD ["node", "--import", "tsx", "packages/relay/src/main.ts"]
