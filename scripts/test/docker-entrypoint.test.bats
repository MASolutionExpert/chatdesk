#!/usr/bin/env bats

ENTRYPOINT_SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/docker-entrypoint.sh"

setup() {
  TEST_DIR="$(mktemp -d)"
  mkdir -p "$TEST_DIR/bin"
  cat << 'EOF' > "$TEST_DIR/bin/node"
#!/bin/sh
echo "node_started: $@"
echo "node_node_options: ${NODE_OPTIONS:-}"
EOF
  chmod +x "$TEST_DIR/bin/node"
}

teardown() {
  rm -rf "$TEST_DIR"
}

@test "docker-entrypoint starts local worker when STORAGE_PROCESSING_MODE is 'auto'" {
  export PATH="$TEST_DIR/bin:$PATH"
  export STORAGE_PROCESSING_MODE=auto
  export WORKER_PORT=9090
  export START_LOCAL_WORKER=auto

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Starting local ChatDesk Media Worker on port 9090" ]]
  [[ "$output" =~ "app_started" ]]
}

@test "docker-entrypoint starts local worker when STORAGE_PROCESSING_MODE is 'local'" {
  export PATH="$TEST_DIR/bin:$PATH"
  export STORAGE_PROCESSING_MODE=local
  export WORKER_PORT=9090
  export START_LOCAL_WORKER=auto

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Starting local ChatDesk Media Worker on port 9090" ]]
  [[ "$output" =~ "app_started" ]]
}

@test "docker-entrypoint does NOT start local worker when STORAGE_PROCESSING_MODE is 'remote'" {
  export PATH="$TEST_DIR/bin:$PATH"
  export STORAGE_PROCESSING_MODE=remote
  export WORKER_PORT=9090
  export START_LOCAL_WORKER=auto

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "Starting local ChatDesk Media Worker" ]]
  [[ "$output" =~ "app_started" ]]
}

@test "docker-entrypoint starts local worker by default when STORAGE_PROCESSING_MODE is unset" {
  export PATH="$TEST_DIR/bin:$PATH"
  unset STORAGE_PROCESSING_MODE
  export WORKER_PORT=8080
  export START_LOCAL_WORKER=auto

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Starting local ChatDesk Media Worker on port 8080" ]]
  [[ "$output" =~ "app_started" ]]
}

@test "docker-entrypoint respects START_LOCAL_WORKER=false even when STORAGE_PROCESSING_MODE is 'local'" {
  export PATH="$TEST_DIR/bin:$PATH"
  export STORAGE_PROCESSING_MODE=local
  export START_LOCAL_WORKER=false

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "Starting local ChatDesk Media Worker" ]]
  [[ "$output" =~ "app_started" ]]
}

@test "docker-entrypoint does NOT start local worker when FILE_UPLOAD_TRANSCODE_VIDEOS is 'false'" {
  export PATH="$TEST_DIR/bin:$PATH"
  export STORAGE_PROCESSING_MODE=auto
  export START_LOCAL_WORKER=auto
  export FILE_UPLOAD_TRANSCODE_VIDEOS=false

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "Starting local ChatDesk Media Worker" ]]
  [[ "$output" =~ "app_started" ]]
}

# ─── Node.js heap ceiling ───────────────────────────────────────────────────
@test "entrypoint computes heap ceilings from cgroup v2 memory.max" {
  export PATH="$TEST_DIR/bin:$PATH"
  printf "4294967296\n" > "$TEST_DIR/memory.max"   # 4 GB
  export CGROUP_V2_MEM_MAX_FILE="$TEST_DIR/memory.max"
  export CGROUP_V1_MEM_LIMIT_FILE="$TEST_DIR/no-such-v1"
  export MEMINFO_FILE="$TEST_DIR/no-such-meminfo"
  export STORAGE_PROCESSING_MODE=local

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Node heap ceiling: server 2662 MB, worker 614 MB (detected 4096 MB)" ]]
  # The worker node gets its own (smaller) cap; the server cap is exported via
  # NODE_OPTIONS for the exec'd server process.
  [[ "$output" =~ "node_node_options: --max-old-space-size=614" ]]
  [[ "$output" =~ "node_started: /app/worker/index.js" ]]
}

@test "entrypoint ignores cgroup v1 unlimited value and falls back to meminfo" {
  export PATH="$TEST_DIR/bin:$PATH"
  printf "9223372036854771712\n" > "$TEST_DIR/limit_in_bytes"   # v1 "unlimited"
  export CGROUP_V2_MEM_MAX_FILE="$TEST_DIR/no-such-v2"
  export CGROUP_V1_MEM_LIMIT_FILE="$TEST_DIR/limit_in_bytes"
  printf "MemTotal:       4194304 kB\n" > "$TEST_DIR/meminfo"
  export MEMINFO_FILE="$TEST_DIR/meminfo"
  export STORAGE_PROCESSING_MODE=local

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "server 2662 MB" ]]
}

@test "entrypoint respects preset NODE_OPTIONS and does not add its own heap flag" {
  export PATH="$TEST_DIR/bin:$PATH"
  printf "4294967296\n" > "$TEST_DIR/memory.max"
  export CGROUP_V2_MEM_MAX_FILE="$TEST_DIR/memory.max"
  export CGROUP_V1_MEM_LIMIT_FILE="$TEST_DIR/no-such-v1"
  export MEMINFO_FILE="$TEST_DIR/no-such-meminfo"
  export NODE_OPTIONS="--max-old-space-size=1234 --trace-gc"
  export STORAGE_PROCESSING_MODE=local

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "Node heap ceiling" ]]
  [[ ! "$output" =~ "max-old-space-size=2662" ]]
  [[ "$output" =~ "node_node_options: --max-old-space-size=1234 --trace-gc" ]]
  [[ "$output" =~ "node_started: /app/worker/index.js" ]]
  [[ "$output" =~ "node_node_options: --max-old-space-size=1234 --trace-gc" ]]
}

@test "entrypoint honors CHATDESK_SERVER/WORKER_MAX_OLD_SPACE_MB overrides" {
  export PATH="$TEST_DIR/bin:$PATH"
  printf "MemTotal:       4194304 kB\n" > "$TEST_DIR/meminfo"
  export CGROUP_V2_MEM_MAX_FILE="$TEST_DIR/no-such-v2"
  export CGROUP_V1_MEM_LIMIT_FILE="$TEST_DIR/no-such-v1"
  export MEMINFO_FILE="$TEST_DIR/meminfo"
  export CHATDESK_SERVER_MAX_OLD_SPACE_MB=3500
  export CHATDESK_WORKER_MAX_OLD_SPACE_MB=400
  export STORAGE_PROCESSING_MODE=local

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Node heap ceiling: server 3500 MB, worker 400 MB (detected 4096 MB)" ]]
  [[ "$output" =~ "node_node_options: --max-old-space-size=400" ]]
}

@test "entrypoint keeps Node defaults on tiny cgroup limits" {
  export PATH="$TEST_DIR/bin:$PATH"
  printf "536870912\n" > "$TEST_DIR/memory.max"   # 512 MB
  export CGROUP_V2_MEM_MAX_FILE="$TEST_DIR/memory.max"
  export CGROUP_V1_MEM_LIMIT_FILE="$TEST_DIR/no-such-v1"
  export MEMINFO_FILE="$TEST_DIR/no-such-meminfo"
  export STORAGE_PROCESSING_MODE=local

  run "$ENTRYPOINT_SCRIPT" echo "app_started"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "max-old-space-size" ]]
  [[ "$output" =~ "app_started" ]]
}
