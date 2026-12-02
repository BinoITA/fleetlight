# syntax=docker/dockerfile:1
# Fleetlight dashboard image: built with pnpm, run as the non-root `node`
# user from Next's standalone output behind the front server (server.mjs).
#
#   docker build -t fleetlight-dashboard .
#   docker compose up -d        # see docker-compose.yml and dashboard.env.example
#
# No secret is baked in. ADMIN_PASSWORD_HASH, SESSION_SECRET, FLEET_SECRET and
# API_KEY come from the environment at run time; without them the dashboard
# refuses to start. The database lives on the /data volume.
#
# The agents are not containerised: they need the host's processes, GPUs and
# service manager. Install them with ./install.sh agent.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
# better-sqlite3 ships prebuilt binaries; the toolchain is the fallback for a
# platform without one.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
ARG PNPM_VERSION=10.32.1
RUN npm install -g "pnpm@${PNPM_VERSION}"
WORKDIR /src
# Manifests first, so the dependency layer stays cached until they change. A
# frozen install checks every workspace project, so all manifests are needed.
# packages/shared comes whole: the root postinstall builds it.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/shared packages/shared
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/agent/package.json packages/agent/
COPY packages/demo/package.json packages/demo/
RUN CI=true pnpm install --frozen-lockfile --filter "@fleetlight/dashboard..."
COPY packages/dashboard packages/dashboard
ARG FLEETLIGHT_VERSION=docker
# Builds packages/shared, then the dashboard; the postbuild step completes
# .next/standalone (server.mjs, bodyCaps.mjs, static files).
RUN NEXT_PUBLIC_APP_VERSION="${FLEETLIGHT_VERSION}" NEXT_TELEMETRY_DISABLED=1 pnpm build

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOST=0.0.0.0 \
    PORT=3030 \
    DB_PATH=/data/fleetlight.db
WORKDIR /app
# Code owned by root, read-only for the service user.
COPY --from=build /src/packages/dashboard/.next/standalone ./
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME /data
EXPOSE 3030
# Healthy when /api/health answers status "ok" (the database responds).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3030) + '/api/health', { signal: AbortSignal.timeout(4000) }).then(r => r.json()).then(j => process.exit(j.status === 'ok' ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "packages/dashboard/server.mjs"]
