#!/bin/sh
set -e

# Root-then-drop: if started as root (the image default, so legacy volumes
# created by older root-run images can be repaired), fix /app/data ownership
# and re-exec this script as the unprivileged chatdesk user. Never run the
# workload itself as root. When the container is started with a non-root
# `user:` (Compose), this branch is skipped entirely.
if [ "$(id -u)" = "0" ]; then
  if command -v gosu >/dev/null 2>&1; then
    chown -R chatdesk:chatdesk /app/data 2>/dev/null || true
    exec gosu chatdesk "$0" "$@"
  fi
  echo "[entrypoint] WARNING: running as root because gosu is unavailable." >&2
fi

WORKER_PORT="${WORKER_PORT:-8080}"
STORAGE_PROCESSING_MODE="${STORAGE_PROCESSING_MODE:-auto}"
START_LOCAL_WORKER="${START_LOCAL_WORKER:-auto}"
FILE_UPLOAD_TRANSCODE_VIDEOS="${FILE_UPLOAD_TRANSCODE_VIDEOS:-true}"
WORKER_URL="${WORKER_URL:-${MEDIA_WORKER_URL:-}}"

# ─── Node.js heap ceiling ───────────────────────────────────────────────────
# Without --max-old-space-size, Node.js caps its JS heap at ~half of the
# (cgroup or host) memory on small machines — a 4 GB container can never use
# more than ~2.1 GB for the app no matter how idle the box is. Compute larger
# explicit ceilings for the server and the media worker, leaving headroom for
# the OS, Postgres and native add-ons (sharp/libvips allocate OUTSIDE the V8
# heap). Ceilings are not reservations — the heap only grows under load.
#
# Opt out by presetting your own NODE_OPTIONS (it already contains
# --max-old-space-size) or per-process via
# CHATDESK_SERVER_MAX_OLD_SPACE_MB / CHATDESK_WORKER_MAX_OLD_SPACE_MB.
# File paths are env-overridable for tests.
CGROUP_V2_MEM_MAX_FILE="${CGROUP_V2_MEM_MAX_FILE:-/sys/fs/cgroup/memory.max}"
CGROUP_V1_MEM_LIMIT_FILE="${CGROUP_V1_MEM_LIMIT_FILE:-/sys/fs/cgroup/memory/memory.limit_in_bytes}"
MEMINFO_FILE="${MEMINFO_FILE:-/proc/meminfo}"

detect_total_ram_mb() {
  # cgroup limits first: inside containers /proc/meminfo shows HOST memory.
  # cgroup values are BYTES; /proc/meminfo MemTotal is kB — both normalized
  # to MB below.
  val=""
  if [ -r "$CGROUP_V2_MEM_MAX_FILE" ]; then
    val="$(head -c 32 "$CGROUP_V2_MEM_MAX_FILE" 2>/dev/null | tr -d '[:space:]')"
    case "$val" in
      ""|"max") val="" ;;
      *) if ! [ "$val" -gt 0 ] 2>/dev/null || [ "$val" -gt 9000000000000 ]; then val=""; fi ;;
    esac
    if [ -n "$val" ]; then val=$(( val / 1024 / 1024 )); fi
  fi
  if [ -z "$val" ] && [ -r "$CGROUP_V1_MEM_LIMIT_FILE" ]; then
    val="$(head -c 32 "$CGROUP_V1_MEM_LIMIT_FILE" 2>/dev/null | tr -d '[:space:]')"
    if ! [ "$val" -gt 0 ] 2>/dev/null || [ "$val" -gt 9000000000000 ]; then
      # v1 "unlimited" is a huge number — treat as no limit.
      val=""
    fi
    if [ -n "$val" ]; then val=$(( val / 1024 / 1024 )); fi
  fi
  if [ -z "$val" ] && [ -r "$MEMINFO_FILE" ]; then
    kb="$(awk '/^MemTotal:/ {print $2; exit}' "$MEMINFO_FILE" 2>/dev/null)"
    if [ -n "$kb" ] && [ "$kb" -gt 0 ] 2>/dev/null; then
      val=$(( kb / 1024 ))
    fi
  fi
  if [ -n "$val" ]; then
    echo "$val"
  fi
  return 0
}

# Pure: echoes "<server_mb> <worker_mb>"; empty means "keep Node defaults".
compute_heap_mbs() {
  total="$1"
  case "$total" in
    ""|*[!0-9]*) return 0 ;;
  esac
  if [ "$total" -le 1024 ]; then
    return 0
  fi
  server=$(( total * 65 / 100 ))
  worker=$(( total * 15 / 100 ))
  if [ "$worker" -lt 256 ]; then worker=256; fi
  if [ "$worker" -gt 1024 ]; then worker=1024; fi
  echo "$server $worker"
  return 0
}

NODE_OPTS_PRESET=0
case "${NODE_OPTIONS:-}" in
  *max-old-space-size*) NODE_OPTS_PRESET=1 ;;
esac

BASE_NODE_OPTIONS="${NODE_OPTIONS:-}"
WORKER_NODE_OPTIONS="$BASE_NODE_OPTIONS"

if [ "$NODE_OPTS_PRESET" = "0" ]; then
  total_mb="$(detect_total_ram_mb)"
  heap_mbs="$(compute_heap_mbs "$total_mb")"
  if [ -n "$heap_mbs" ]; then
    default_server_mb="${heap_mbs%% *}"
    default_worker_mb="${heap_mbs#* }"
    SERVER_MAX_OLD_SPACE_MB="${CHATDESK_SERVER_MAX_OLD_SPACE_MB:-$default_server_mb}"
    WORKER_MAX_OLD_SPACE_MB="${CHATDESK_WORKER_MAX_OLD_SPACE_MB:-$default_worker_mb}"
    case "$SERVER_MAX_OLD_SPACE_MB" in
      ""|*[!0-9]*) SERVER_MAX_OLD_SPACE_MB="" ;;
    esac
    case "$WORKER_MAX_OLD_SPACE_MB" in
      ""|*[!0-9]*) WORKER_MAX_OLD_SPACE_MB="" ;;
    esac
    if [ -n "$SERVER_MAX_OLD_SPACE_MB" ]; then
      echo "[entrypoint] Node heap ceiling: server ${SERVER_MAX_OLD_SPACE_MB} MB, worker ${WORKER_MAX_OLD_SPACE_MB:-default} MB (detected ${total_mb} MB)."
      if [ -n "$BASE_NODE_OPTIONS" ]; then
        NODE_OPTIONS="--max-old-space-size=${SERVER_MAX_OLD_SPACE_MB} ${BASE_NODE_OPTIONS}"
      else
        NODE_OPTIONS="--max-old-space-size=${SERVER_MAX_OLD_SPACE_MB}"
      fi
      export NODE_OPTIONS
      if [ -n "$WORKER_MAX_OLD_SPACE_MB" ]; then
        WORKER_NODE_OPTIONS="--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}"
        if [ -n "$BASE_NODE_OPTIONS" ]; then
          WORKER_NODE_OPTIONS="${WORKER_NODE_OPTIONS} ${BASE_NODE_OPTIONS}"
        fi
      fi
    fi
  fi
fi

should_start_local_worker() {
  if [ "$START_LOCAL_WORKER" = "false" ]; then
    return 1
  fi
  if [ "$START_LOCAL_WORKER" = "true" ]; then
    return 0
  fi
  if [ "$FILE_UPLOAD_TRANSCODE_VIDEOS" = "false" ] || [ "$FILE_UPLOAD_TRANSCODE_VIDEOS" = "0" ] || [ "$FILE_UPLOAD_TRANSCODE_VIDEOS" = "no" ] || [ "$FILE_UPLOAD_TRANSCODE_VIDEOS" = "off" ]; then
    return 1
  fi
  if [ "$STORAGE_PROCESSING_MODE" = "remote" ]; then
    return 1
  fi
  if [ "$STORAGE_PROCESSING_MODE" = "local" ] || [ "$STORAGE_PROCESSING_MODE" = "auto" ]; then
    return 0
  fi
  case "$WORKER_URL" in
    *127.0.0.1*|*localhost*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

if should_start_local_worker; then
  echo "[entrypoint] Starting local ChatDesk Media Worker on port ${WORKER_PORT}..."
  # Simple supervision: the loop restarts the worker if it crashes, so a
  # backgrounded one-shot `node ... &` cannot leave media processing silently
  # dead until the next container restart. The loop itself runs in the
  # background; signal handling is unaffected — PID 1 is still the exec'd
  # server process below, and stopping the container kills the whole process
  # tree (the sleep/loop children never outlive it).
  #
  # The loop exits as soon as the exec'd server process (our parent, unchanged
  # PID across exec) is gone, so it never outlives the main service — this
  # also keeps 'run ...' style tests (bats) from hanging on open pipes.
  (
    set +e
    parent_pid="$PPID"
    while :; do
      WORKER_PORT="${WORKER_PORT}" PORT="${WORKER_PORT}" DATA_DIR="${DATA_DIR:-/app/data}" NODE_OPTIONS="${WORKER_NODE_OPTIONS}" node /app/worker/index.js
      echo "[entrypoint] Local media worker exited (code=$?); restarting in 1s..." >&2
      sleep 1
      kill -0 "$parent_pid" 2>/dev/null || exit 0
    done
  ) &
fi

exec "$@"
