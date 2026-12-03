#!/bin/sh
# agentmemory container entrypoint (iii 0.25.1, Worker Compose).
#
# Runs as root long enough to:
#   1. Ensure /data exists and is owned by `node:node`. Bind-mounts on
#      macOS Docker Desktop usually translate UIDs transparently, but
#      named volumes start root-owned 755 and need an explicit chown.
#   2. Seed the engine's persisted observability config on first boot
#      (/data/config/iii-observability.yaml), so 0.25's on-disk trace store
#      stays off and the 0.11.2-era settings (in-memory exporter, full
#      sampling, console logs) carry over. Later edits to the file win.
#   3. Write the agentmemory worker's env_file from the container
#      environment: iii compose does not pass its own environment to
#      workers, and an allowlist would silently drop deployment variables
#      (LOKI_*, TEMPO_OTLP_ENDPOINT, PROMETHEUS_*, embedding config, ...).
#
# Then execs `iii compose --up --frozen` under `gosu node:node`. Compose
# starts the 0.25.1 engine (this binary), the baked state/http packages and
# `node dist/index.mjs` (the worker; the agentmemory CLI is not involved).
#
# Store paths are unchanged from the 0.11.2 image: state in
# /data/state_store.db, streams in /data/stream_store. This relies on the
# state worker's kv file_based adapter reading the store the 0.11.2
# in-engine iii-state wrote; upstream states the 0.22.1 -> 0.25 move keeps
# file state, but the 0.11.2 -> 0.25 jump is not covered by that claim.

set -eu

DATA_DIR="${AGENTMEMORY_DATA_DIR:-/data}"
APP_DIR=/opt/agentmemory
RUNTIME_DIR="$APP_DIR/runtime"
NODE_HOME=/home/node
ENV_FILE="$RUNTIME_DIR/agentmemory.env"

if [ "$DATA_DIR" != /data ]; then
  # worker-compose.yaml hard-codes /data for the state, stream and config
  # stores, like the 0.11.2 entrypoint did for iii-config.yaml.
  echo "agentmemory-entrypoint: AGENTMEMORY_DATA_DIR must be /data in this image (got $DATA_DIR)" >&2
  exit 1
fi

mkdir -p "$DATA_DIR" "$DATA_DIR/config" "$NODE_HOME/.agentmemory" "$RUNTIME_DIR"
chown -R node:node "$DATA_DIR" "$NODE_HOME"
chown node:node "$RUNTIME_DIR"
chmod 700 "$RUNTIME_DIR"

# AGENTMEMORY_READY_TIMEOUT_MS used to bound the CLI's wait for the worker.
# Under Compose the equivalent bound is the project/container
# startup_timeout (default 300s), which worker-compose.yaml reads from
# AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT.
if [ -n "${AGENTMEMORY_READY_TIMEOUT_MS:-}" ] && [ -z "${AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT:-}" ]; then
  case "$AGENTMEMORY_READY_TIMEOUT_MS" in
    *[!0-9]*)
      echo "agentmemory-entrypoint: ignoring non-numeric AGENTMEMORY_READY_TIMEOUT_MS=$AGENTMEMORY_READY_TIMEOUT_MS" >&2 ;;
    *)
      secs=$(( (AGENTMEMORY_READY_TIMEOUT_MS + 999) / 1000 ))
      [ "$secs" -ge 1 ] || secs=1
      export AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT="${secs}s" ;;
  esac
fi
# Every ${VAR} in worker-compose.yaml must be set: iii compose has no
# usable default syntax.
export AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT="${AGENTMEMORY_COMPOSE_STARTUP_TIMEOUT:-300s}"
# 5000 ms is the state worker's own default flush cadence.
export AGENTMEMORY_STATE_SAVE_INTERVAL_MS="${AGENTMEMORY_STATE_SAVE_INTERVAL_MS:-5000}"
case "$AGENTMEMORY_STATE_SAVE_INTERVAL_MS" in
  ''|*[!0-9]*)
    echo "agentmemory-entrypoint: AGENTMEMORY_STATE_SAVE_INTERVAL_MS must be a positive integer (ms)" >&2
    exit 1 ;;
esac
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"

OBS_CONFIG="$DATA_DIR/config/iii-observability.yaml"
if [ ! -e "$OBS_CONFIG" ]; then
  cat > "$OBS_CONFIG" <<'EOF'
id: iii-observability
name: Observability
description: ''
schema: {}
value:
  enabled: true
  service_name: agentmemory
  exporter: memory
  sampling_ratio: 1.0
  metrics_enabled: true
  logs_enabled: true
  logs_console_output: true
  trace_storage:
    enabled: false
    directory: /data/observability/traces
EOF
  chown node:node "$OBS_CONFIG"
  chmod 600 "$OBS_CONFIG"
fi

# KEY=VALUE per line. III_* names are reserved or retired under compose
# (III_URL, III_COMPOSE_*, III_CONFIG_*, ...); worker-compose.yaml sets the
# ones the worker reads. A value with a newline cannot be expressed.
(umask 077; AGENTMEMORY_ENV_FILE_TARGET="$ENV_FILE" node <<'NODE'
const fs = require("node:fs");
const target = process.env.AGENTMEMORY_ENV_FILE_TARGET;
const skip = new Set(["AGENTMEMORY_ENV_FILE_TARGET", "HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "_", "HOSTNAME", "TINI_SUBREAPER"]);
const lines = [];
for (const [key, value] of Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))) {
  if (skip.has(key) || key.startsWith("III_") || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
  if (value.includes("\n") || value.includes("\r")) {
    console.error(`agentmemory-entrypoint: not forwarding ${key} (value contains a newline)`);
    continue;
  }
  lines.push(`${key}=${value}`);
}
fs.writeFileSync(target, lines.join("\n") + "\n", { mode: 0o600 });
NODE
)
chown node:node "$ENV_FILE"

cd "$APP_DIR"
exec gosu node:node /usr/local/bin/iii compose \
  --namespace agentmemory --up --frozen --file "$APP_DIR/worker-compose.yaml"
