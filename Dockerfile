FROM node:26-alpine AS base
RUN apk upgrade --no-cache
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app
COPY package.json ./
# Node Alpine omits Corepack; npm is used only to install the pinned bootstrap tools.
RUN npm install -g npm@12.0.1 corepack@0.35.0 && corepack enable && corepack prepare --activate

FROM python:3.13.18-alpine3.24 AS dbt-tools
# dbt 1.12.6 requires parser wheels unavailable on Alpine; use the compatible 1.11 line.
# https://pypi.org/project/dbt-core-experimental-parser/2.0.8/
RUN apk add --no-cache build-base && \
    pip install --no-cache-dir \
    dbt-core==1.11.16 \
    dbt-clickhouse==1.10.3 \
    sqlfluff==4.4.0 \
    sqlfluff-templater-dbt==4.4.0 \
    sqlparse==0.6.0 \
    certifi==2026.10.19

# ── Native FIT decoder: CMake + vcpkg ────────────────────────────────
FROM python:3.13.18-alpine3.24 AS fit-decoder-build
ENV VCPKG_ROOT=/opt/vcpkg
ENV VCPKG_FORCE_SYSTEM_BINARIES=1
ARG VCPKG_COMMIT=9e593bb18ea69cc5095e012465dcd675a822ed0d
RUN printf '%s %s %s\n' \
      'cmake==4.5.1' \
      '--hash=sha256:01854c444de79634a0d7fc98d70fb6a06a9d42bee316efb09623fe35f2b9fa83' \
      '--hash=sha256:fd34cff601237196e9354adec94db05db73cecb4a0edd6d0574b58361e3b75c5' \
      > /tmp/cmake-requirements.txt && \
    pip install --no-cache-dir --only-binary=:all: --require-hashes --requirement /tmp/cmake-requirements.txt && \
    rm /tmp/cmake-requirements.txt
RUN apk add --no-cache \
      bash \
      build-base \
      curl \
      git \
      linux-headers \
      ninja \
      pkgconfig \
      tar \
      unzip \
      zip && \
    git clone https://github.com/microsoft/vcpkg.git "$VCPKG_ROOT" && \
    git -C "$VCPKG_ROOT" checkout "$VCPKG_COMMIT" && \
    "$VCPKG_ROOT/bootstrap-vcpkg.sh" -disableMetrics

WORKDIR /src/native/fit-decoder
COPY native/fit-decoder ./
COPY src/fit/fixtures/test.fit src/fit/fixtures/climbing.fit /src/src/fit/fixtures/
RUN --mount=type=cache,id=vcpkg-downloads,target=/opt/vcpkg/downloads \
    --mount=type=cache,id=vcpkg-archives,target=/root/.cache/vcpkg/archives \
    cmake --preset release && \
    cmake --build --preset release && \
    ctest --preset release

# ── Source stage: just copy files, no install ─────────────────────────
FROM base AS source
WORKDIR /app
COPY . .

# ── Workspace manifests: package graph without source files ──────────────
FROM base AS workspace-manifests
WORKDIR /app
ENV CYPRESS_INSTALL_BINARY=0
ARG DEPENDENCY_CACHE_BUST
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY packages/server/package.json ./packages/server/
COPY packages/mcp-app/package.json ./packages/mcp-app/
COPY packages/mcp-contracts/package.json ./packages/mcp-contracts/
COPY packages/web/package.json ./packages/web/
COPY packages/whoop-whoop/package.json ./packages/whoop-whoop/
COPY packages/eight-sleep/package.json ./packages/eight-sleep/
COPY packages/zwift-client/package.json ./packages/zwift-client/
COPY packages/zepp-client/package.json ./packages/zepp-client/
COPY packages/trainerroad-client/package.json ./packages/trainerroad-client/
COPY packages/mountain-project-client/package.json ./packages/mountain-project-client/
COPY packages/trainingpeaks-connect/package.json ./packages/trainingpeaks-connect/
COPY packages/kaya-client/package.json ./packages/kaya-client/
COPY packages/provider-http/package.json ./packages/provider-http/
COPY packages/peloton-client/package.json ./packages/peloton-client/
COPY packages/xert-client/package.json ./packages/xert-client/
COPY packages/format/package.json ./packages/format/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/filter-columns/package.json ./packages/filter-columns/
COPY packages/scoring/package.json ./packages/scoring/
COPY packages/nutrition/package.json ./packages/nutrition/
COPY packages/training/package.json ./packages/training/
COPY packages/cycling-power/package.json ./packages/cycling-power/
COPY packages/climbing-catalogue/package.json ./packages/climbing-catalogue/
COPY packages/stats/package.json ./packages/stats/
COPY packages/onboarding/package.json ./packages/onboarding/
COPY packages/providers-meta/package.json ./packages/providers-meta/
COPY packages/auth/package.json ./packages/auth/
COPY packages/heart-rate-variability/package.json ./packages/heart-rate-variability/
COPY packages/imu/package.json ./packages/imu/
COPY packages/recovery/package.json ./packages/recovery/
COPY packages/zones/package.json ./packages/zones/

# ── Workspace dependencies: full install for web build tooling ───────────
FROM workspace-manifests AS workspace-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    echo "$DEPENDENCY_CACHE_BUST" >/dev/null && \
    pnpm install --force --frozen-lockfile

# ── Server production dependencies: stays cached across source-only changes ──
FROM workspace-manifests AS server-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    echo "$DEPENDENCY_CACHE_BUST" >/dev/null && \
    pnpm install --force --prod --frozen-lockfile --filter dofek-server...

# ── Client build: full source + Vite build (assets copied into server stage)
FROM workspace-deps AS client-build
COPY . .
ARG COMMIT_HASH
ENV COMMIT_HASH=${COMMIT_HASH}
ARG VITE_ASSET_BASE_URL=/
ENV VITE_ASSET_BASE_URL=${VITE_ASSET_BASE_URL}
ARG REQUIRE_SENTRY_RELEASE_UPLOAD=false
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,required=false \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/SENTRY_AUTH_TOKEN 2>/dev/null || true)" \
    && REQUIRE_SENTRY_AUTH_TOKEN="$REQUIRE_SENTRY_RELEASE_UPLOAD" \
    && export SENTRY_AUTH_TOKEN REQUIRE_SENTRY_AUTH_TOKEN \
    && pnpm --filter dofek-mcp-app build \
    && cd packages/web && pnpm run build

# ── Shared Node runtime ────────────────────────────────────────────────
FROM base AS runtime
ARG COMMIT_HASH
ENV NODE_ENV=production
ENV SENTRY_RELEASE=${COMMIT_HASH}
WORKDIR /app

RUN apk add --no-cache ca-certificates libbz2 libstdc++
COPY --from=fit-decoder-build /src/.build/fit-decoder/bin/dofek-fit-decoder /usr/local/bin/

COPY --from=source --chown=node:node /app/src ./src
COPY --from=source --chown=node:node /app/package.json .
COPY --from=source --chown=node:node /app/pnpm-workspace.yaml .
COPY --from=server-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=server-deps --chown=node:node /app/packages ./packages
COPY --from=source --chown=node:node /app/packages/server/src ./packages/server/src
COPY --from=source --chown=node:node /app/packages/server/package.json ./packages/server/
COPY --from=source --chown=node:node /app/packages/mcp-contracts/src ./packages/mcp-contracts/src
COPY --from=source --chown=node:node /app/packages/mcp-contracts/package.json ./packages/mcp-contracts/
COPY --from=source --chown=node:node /app/packages/whoop-whoop/src ./packages/whoop-whoop/src
COPY --from=source --chown=node:node /app/packages/whoop-whoop/package.json ./packages/whoop-whoop/
COPY --from=source --chown=node:node /app/packages/eight-sleep/src ./packages/eight-sleep/src
COPY --from=source --chown=node:node /app/packages/eight-sleep/package.json ./packages/eight-sleep/
COPY --from=source --chown=node:node /app/packages/zwift-client/src ./packages/zwift-client/src
COPY --from=source --chown=node:node /app/packages/zwift-client/package.json ./packages/zwift-client/
COPY --from=source --chown=node:node /app/packages/zepp-client/src ./packages/zepp-client/src
COPY --from=source --chown=node:node /app/packages/zepp-client/package.json ./packages/zepp-client/
COPY --from=source --chown=node:node /app/packages/trainerroad-client/src ./packages/trainerroad-client/src
COPY --from=source --chown=node:node /app/packages/trainerroad-client/package.json ./packages/trainerroad-client/
COPY --from=source --chown=node:node /app/packages/mountain-project-client/src ./packages/mountain-project-client/src
COPY --from=source --chown=node:node /app/packages/mountain-project-client/package.json ./packages/mountain-project-client/
COPY --from=source --chown=node:node /app/packages/trainingpeaks-connect/src ./packages/trainingpeaks-connect/src
COPY --from=source --chown=node:node /app/packages/trainingpeaks-connect/package.json ./packages/trainingpeaks-connect/
COPY --from=source --chown=node:node /app/packages/kaya-client/src ./packages/kaya-client/src
COPY --from=source --chown=node:node /app/packages/kaya-client/package.json ./packages/kaya-client/
COPY --from=source --chown=node:node /app/packages/provider-http/src ./packages/provider-http/src
COPY --from=source --chown=node:node /app/packages/provider-http/package.json ./packages/provider-http/
COPY --from=source --chown=node:node /app/packages/peloton-client/src ./packages/peloton-client/src
COPY --from=source --chown=node:node /app/packages/peloton-client/package.json ./packages/peloton-client/
COPY --from=source --chown=node:node /app/packages/xert-client/src ./packages/xert-client/src
COPY --from=source --chown=node:node /app/packages/xert-client/package.json ./packages/xert-client/
COPY --from=source --chown=node:node /app/packages/format/src ./packages/format/src
COPY --from=source --chown=node:node /app/packages/format/package.json ./packages/format/
COPY --from=source --chown=node:node /app/packages/telemetry/src ./packages/telemetry/src
COPY --from=source --chown=node:node /app/packages/telemetry/package.json ./packages/telemetry/
COPY --from=source --chown=node:node /app/packages/filter-columns/src ./packages/filter-columns/src
COPY --from=source --chown=node:node /app/packages/filter-columns/package.json ./packages/filter-columns/
COPY --from=source --chown=node:node /app/packages/stats/src ./packages/stats/src
COPY --from=source --chown=node:node /app/packages/stats/package.json ./packages/stats/
COPY --from=source --chown=node:node /app/packages/scoring/src ./packages/scoring/src
COPY --from=source --chown=node:node /app/packages/scoring/package.json ./packages/scoring/
COPY --from=source --chown=node:node /app/packages/nutrition/src ./packages/nutrition/src
COPY --from=source --chown=node:node /app/packages/nutrition/package.json ./packages/nutrition/
COPY --from=source --chown=node:node /app/packages/onboarding/src ./packages/onboarding/src
COPY --from=source --chown=node:node /app/packages/onboarding/package.json ./packages/onboarding/
COPY --from=source --chown=node:node /app/packages/auth/src ./packages/auth/src
COPY --from=source --chown=node:node /app/packages/auth/package.json ./packages/auth/
COPY --from=source --chown=node:node /app/packages/training/src ./packages/training/src
COPY --from=source --chown=node:node /app/packages/training/package.json ./packages/training/
COPY --from=source --chown=node:node /app/packages/cycling-power/src ./packages/cycling-power/src
COPY --from=source --chown=node:node /app/packages/cycling-power/package.json ./packages/cycling-power/
COPY --from=source --chown=node:node /app/packages/climbing-catalogue/src ./packages/climbing-catalogue/src
COPY --from=source --chown=node:node /app/packages/climbing-catalogue/package.json ./packages/climbing-catalogue/
COPY --from=source --chown=node:node /app/packages/heart-rate-variability/src ./packages/heart-rate-variability/src
COPY --from=source --chown=node:node /app/packages/heart-rate-variability/package.json ./packages/heart-rate-variability/
COPY --from=source --chown=node:node /app/packages/imu/src ./packages/imu/src
COPY --from=source --chown=node:node /app/packages/imu/package.json ./packages/imu/
COPY --from=source --chown=node:node /app/packages/recovery/src ./packages/recovery/src
COPY --from=source --chown=node:node /app/packages/recovery/package.json ./packages/recovery/
COPY --from=source --chown=node:node /app/packages/zones/src ./packages/zones/src
COPY --from=source --chown=node:node /app/packages/zones/package.json ./packages/zones/
COPY --from=source --chown=node:node /app/packages/providers-meta/src ./packages/providers-meta/src
COPY --from=source --chown=node:node /app/packages/providers-meta/package.json ./packages/providers-meta/
RUN corepack disable && \
    rm -rf /pnpm /root/.cache/node/corepack /root/.local/share/pnpm /usr/local/lib/node_modules/npm
# Link workspace packages so bare-specifier imports resolve
RUN ln -sfn /app node_modules/dofek && \
    ln -sfn /app/packages/eight-sleep node_modules/eight-sleep-client && \
    ln -sfn /app/packages/zwift-client node_modules/zwift-client && \
    ln -sfn /app/packages/zepp-client node_modules/zepp-client && \
    ln -sfn /app/packages/trainerroad-client node_modules/trainerroad-client && \
    ln -sfn /app/packages/trainingpeaks-connect node_modules/trainingpeaks-connect && \
    ln -sfn /app/packages/whoop-whoop node_modules/whoop-whoop && \
    mkdir -p node_modules/@dofek && \
    ln -sfn /app/packages/kaya-client node_modules/@dofek/kaya-client && \
    ln -sfn /app/packages/format node_modules/@dofek/format && \
    ln -sfn /app/packages/telemetry node_modules/@dofek/telemetry && \
    ln -sfn /app/packages/filter-columns node_modules/@dofek/filter-columns && \
    ln -sfn /app/packages/stats node_modules/@dofek/stats && \
    ln -sfn /app/packages/scoring node_modules/@dofek/scoring && \
    ln -sfn /app/packages/nutrition node_modules/@dofek/nutrition && \
    ln -sfn /app/packages/onboarding node_modules/@dofek/onboarding && \
    ln -sfn /app/packages/training node_modules/@dofek/training && \
    ln -sfn /app/packages/cycling-power node_modules/@dofek/cycling-power && \
    ln -sfn /app/packages/climbing-catalogue node_modules/@dofek/climbing-catalogue && \
    ln -sfn /app/packages/auth node_modules/@dofek/auth && \
    ln -sfn /app/packages/heart-rate-variability node_modules/@dofek/heart-rate-variability && \
    ln -sfn /app/packages/imu node_modules/@dofek/imu && \
    ln -sfn /app/packages/providers-meta node_modules/@dofek/providers && \
    ln -sfn /app/packages/provider-http node_modules/@dofek/provider-http && \
    ln -sfn /app/packages/mountain-project-client node_modules/@dofek/mountain-project && \
    ln -sfn /app/packages/peloton-client node_modules/@dofek/peloton && \
    ln -sfn /app/packages/xert-client node_modules/@dofek/xert && \
    ln -sfn /app/packages/recovery node_modules/@dofek/recovery && \
    ln -sfn /app/packages/zones node_modules/@dofek/zones

# Non-secret config (.env)
COPY --from=source --chown=node:node /app/.env .
COPY --chown=node:node entrypoint.sh .

# ── Userspace WireGuard client for the portable Fly runner ─────────────
# Pin the post-v1.1.3 Landlock/TCP listener fix. go list -m maps the commit to
# v1.1.4-0.20261116004624-e00074911d2e (https://github.com/windtf/wireproxy).
FROM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS wireproxy-build
RUN apk add --no-cache ca-certificates git
ENV CGO_ENABLED=0
RUN GOBIN=/out go install -trimpath -ldflags="-s -w" \
    github.com/windtf/wireproxy/cmd/wireproxy@e00074911d2e8b23bac6b74703fa1a2b522cff2b

# ── Portable provider sync worker ──────────────────────────────────────
FROM runtime AS pipeline-runner
RUN apk add --no-cache bash
COPY --from=wireproxy-build /out/wireproxy /usr/local/bin/wireproxy
COPY --from=wireproxy-build \
  /go/pkg/mod/github.com/windtf/wireproxy@v1.1.4-0.20261116004624-e00074911d2e/LICENSE \
  /usr/share/licenses/wireproxy/LICENSE
COPY deploy/fly-runner/wireguard-client.sh ./deploy/fly-runner/
USER 1000:1000
ENTRYPOINT ["bash", "/app/deploy/fly-runner/wireguard-client.sh"]

# ── Server image (Express API + sync worker) ────────────────────────────
FROM runtime AS server
RUN apk add --no-cache iproute2 wireguard-tools haproxy
COPY deploy/fly-runner/wireguard-gateway.sh deploy/fly-runner/haproxy.cfg ./deploy/fly-runner/
COPY --from=dbt-tools /usr/local/bin/python3.13 /usr/local/bin/python3.13
COPY --from=dbt-tools /usr/local/bin/dbt /usr/local/bin/dbt
COPY --from=dbt-tools /usr/local/bin/sqlfluff /usr/local/bin/sqlfluff
COPY --from=dbt-tools /usr/local/lib/python3.13 /usr/local/lib/python3.13
COPY --from=dbt-tools /usr/local/lib/libpython3.13.so* /usr/local/lib/
COPY --from=source --chown=node:node /app/analytics ./analytics
COPY --from=source --chown=node:node /app/drizzle ./drizzle
COPY --from=source --chown=node:node /app/scripts ./scripts
COPY --from=client-build --chown=node:node /app/packages/mcp-app/dist ./packages/mcp-app/dist

# Built web shell for Express; Vite assets may be served from the configured CDN base.
COPY --from=client-build --chown=node:node /app/packages/web/dist ./packages/web/dist

# Create job-files directory for upload chunks (volume mount point)
RUN mkdir -p /app/job-files && chown node:node /app/job-files
# Create updates directory for OTA bundles (bind mount point)
RUN mkdir -p /app/updates && chown node:node /app/updates

# Run as non-root user (node user is built into node:26-alpine, uid/gid 1000)
USER 1000:1000

ENTRYPOINT ["./entrypoint.sh"]
CMD ["sync"]
