# Local-all-fixes image: builds agentmemory's dist/ from this checkout (NOT
# the published npm package) and bundles it on top of node:22-slim with the
# pinned iii binary from iiidev/iii.
#
# Runtime is iii 0.25.1 under Worker Compose (docker/runtime/): the engine
# runs only built-ins (worker manager, configuration, iii-stream); state
# and http are registry packages (versions + sha256 in
# docker/runtime/worker-compose.lock) downloaded and verified at BUILD time
# into the image, so container start needs no network. Bump the lock with
# `iii compose build` against an edited worker-compose.yaml.
#
# Build context is the agentmemory repo root, not docker/. Run with:
#   docker build -f docker/Dockerfile -t agentmemory-local:latest .
#
# Multi-stage, so a host needs only git + docker (no node): a deploy can clone
# a pinned ref and build it as-is. Base images are pinned by multi-arch index
# digest (valid on amd64 and arm64); bump tag and digest together.
#
# Pattern mirrors deploy/coolify/Dockerfile but installs our own code so
# the running container reflects the checked-out ref.

ARG III_VERSION=0.25.1
ARG NODE_IMAGE=node:22-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
ARG III_IMAGE=iiidev/iii:0.25.1@sha256:5cdf5ea82b95bbc8d929f22315ba293ca6221428c4f57d5afd769c37a92eecb1

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json tsconfig.json tsdown.config.ts iii-config.yaml iii-config.docker.yaml docker-compose.yml ./
COPY src/ ./src/
RUN npm install --no-fund --no-audit --legacy-peer-deps && npm run build

FROM ${III_IMAGE} AS iii-image

FROM ${NODE_IMAGE}

ARG III_VERSION=0.25.1

# tini  — proper init so signals reach the agentmemory process
# gosu  — drop root in the entrypoint after fixing /data perms
# curl  — healthcheck
# openssl + ca-certs — TLS to the embedding endpoint (vLLM, etc.)
# procps — ps/top for in-container debugging (CPU/RSS triage)
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates tini gosu curl procps \
 && rm -rf /var/lib/apt/lists/*

COPY --from=iii-image /app/iii /usr/local/bin/iii
RUN iii --version 2>&1 | tr -s " \t" "\n" | grep -qxF "${III_VERSION}" \
 || { echo "the iii image does not contain iii ${III_VERSION}" >&2; exit 1; }

WORKDIR /opt/agentmemory

# Install the production-side npm deps that aren't bundled by tsdown, from a
# stub package.json. The repo commits no lockfile, so the direct deps are
# pinned to exact versions from docker/runtime-deps.json (the set verified on
# the live deployment); a dependency missing from that file fails the build
# rather than silently floating. iii-sdk and @iii-dev/helpers must match the
# engine binary above (0.25.1). Transitive deps still resolve at build time.
COPY package.json ./agentmemory-source-package.json
COPY docker/runtime-deps.json ./runtime-deps.json
RUN node -e "const p=require('./agentmemory-source-package.json'); \
    const pins=require('./runtime-deps.json'); \
    const missing=Object.keys(p.dependencies||{}).filter(d=>!(d in pins)); \
    if(missing.length){console.error('docker/runtime-deps.json lacks: '+missing.join(', '));process.exit(1);} \
    const deps={}; for(const d of Object.keys(p.dependencies)) deps[d]=pins[d]; \
    const stub={name:'agentmemory-runtime',version:'1.0.0',private:true, \
                dependencies:deps}; \
    require('fs').writeFileSync('package.json', JSON.stringify(stub,null,2));" \
 && npm install --omit=dev --omit=optional --no-fund --no-audit --legacy-peer-deps \
 && rm agentmemory-source-package.json runtime-deps.json

COPY --from=build /src/dist/ ./dist/

# Convenient `agentmemory` command, so `node /opt/agentmemory/dist/cli.mjs`
# doesn't appear everywhere.
RUN ln -s /opt/agentmemory/dist/cli.mjs /usr/local/bin/agentmemory \
 && chmod +x /opt/agentmemory/dist/cli.mjs

# Worker Compose project, worker manifest and package lock. The packages
# are fetched here (network at build time only) and checked against the
# lock's sha256; the entrypoint runs `iii compose --up --frozen`, which uses
# this cache and fails rather than re-resolving if the lock is stale.
# Compose state (package cache, daemon state, worker logs) lives in the
# image layer, not on the /data volume.
COPY --chown=node:node --chmod=0644 docker/runtime/agentmemory.worker.yaml ./iii.worker.yaml
COPY --chown=node:node --chmod=0644 docker/runtime/worker-compose.yaml docker/runtime/worker-compose.lock ./
ENV III_COMPOSE_STATE_DIR=/opt/agentmemory/compose-state
RUN mkdir -p "$III_COMPOSE_STATE_DIR" \
 && HOME=/tmp AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT=300s AGENTMEMORY_STATE_SAVE_INTERVAL_MS=5000 MALLOC_ARENA_MAX=2 \
    iii compose build --frozen --file /opt/agentmemory/worker-compose.yaml \
 && chown node:node /opt/agentmemory \
 && chown -R node:node "$III_COMPOSE_STATE_DIR" \
 && rm -rf /tmp/.iii

ENV AGENTMEMORY_III_VERSION=${III_VERSION} \
    AGENTMEMORY_DATA_DIR=/data \
    III_TELEMETRY_ENABLED=false \
    MALLOC_ARENA_MAX=2 \
    TINI_SUBREAPER=1

EXPOSE 3111 3112 3113 9464 49134

# start-period covers the ~70s iii-engine index load on boot so the
# container reports `starting` (not `unhealthy`) until the engine is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3111/agentmemory/livez || exit 1

COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/agentmemory-entrypoint.sh

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agentmemory-entrypoint.sh"]
