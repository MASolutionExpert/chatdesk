#!/usr/bin/env bats
# Post-promotion carry tests for scripts/next-dev-version.sh: when the
# stable tag v{major}.{minor}.{patch} for the current dev base already
# exists on origin, the next dev version must restart on the NEXT base
# (single-digit carry law) instead of continuing X.Y.Z-dev.(N+1) — versions
# that are SemVer-LOWER than the stable that was already published from
# that series. git is stubbed through PATH (same pattern the neighboring
# bats files use to stub binaries).

SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/next-dev-version.sh"

setup() {
  STUB_BIN="$(mktemp -d)"
  # git stub: the list of existing STABLE tags is read from $TAGS_FILE
  # (one version per line, e.g. "2.0.1" for tag v2.0.1).
  # `git ls-remote --tags origin refs/tags/vX.Y.Z` prints a ref line iff
  # the tag is in the list, otherwise empty output (tag absent).
  TAGS_FILE="$STUB_BIN/tags"
  : > "$TAGS_FILE"
  cat > "$STUB_BIN/git" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == "ls-remote" ]]; then
  ref="${*: -1}"
  tag="${ref#refs/tags/v}"
  if [[ -f "$TAGS_FILE" ]] && grep -Fxq "$tag" "$TAGS_FILE"; then
    printf '0000000000000000000000000000000000000000\trefs/tags/v%s\n' "$tag"
  fi
  exit 0
fi
exit 0
EOF
  chmod +x "$STUB_BIN/git"
  export PATH="$STUB_BIN:$PATH"
  export TAGS_FILE
}

teardown() {
  if [[ -n "${STUB_BIN:-}" ]]; then
    rm -rf "$STUB_BIN"
  fi
}

add_tags() {
  printf '%s\n' "$@" >> "$TAGS_FILE"
}

@test "no stable tag: dev counter just increments" {
  add_tags "2.0.0"
  run bash "$SCRIPT" 2.0.1-dev.3
  [ "$status" -eq 0 ]
  [ "$output" = "2.0.1-dev.4" ]
}

@test "stable tag exists: restart on the next patch base (2.0.1-dev.3 + v2.0.1 -> 2.0.2-dev.1)" {
  add_tags "2.0.1"
  run bash "$SCRIPT" 2.0.1-dev.3
  [ "$status" -eq 0 ]
  [ "$output" = "2.0.2-dev.1" ]
}

@test "carry law on patch 9: 1.2.9-dev.3 + v1.2.9 -> 1.3.0-dev.1" {
  add_tags "1.2.9"
  run bash "$SCRIPT" 1.2.9-dev.3
  [ "$status" -eq 0 ]
  [ "$output" = "1.3.0-dev.1" ]
}

@test "carry law across minor 9: 1.9.9-dev.2 + v1.9.9 -> 2.0.0-dev.1" {
  add_tags "1.9.9"
  run bash "$SCRIPT" 1.9.9-dev.2
  [ "$status" -eq 0 ]
  [ "$output" = "2.0.0-dev.1" ]
}

@test "patch 9 carry stays inside the minor: 1.9.0-dev.2 + v1.9.0 -> 1.9.1-dev.1" {
  add_tags "1.9.0"
  run bash "$SCRIPT" 1.9.0-dev.2
  [ "$status" -eq 0 ]
  [ "$output" = "1.9.1-dev.1" ]
}

@test "counter restarts at dev.1 even at dev.9: 1.2.0-dev.9 + v1.2.0 -> 1.2.1-dev.1" {
  add_tags "1.2.0"
  run bash "$SCRIPT" 1.2.0-dev.9
  [ "$status" -eq 0 ]
  [ "$output" = "1.2.1-dev.1" ]
}

@test "chained stable tags keep carrying: v2.0.1 and v2.0.2 -> 2.0.3-dev.1" {
  add_tags "2.0.1" "2.0.2"
  run bash "$SCRIPT" 2.0.1-dev.3
  [ "$status" -eq 0 ]
  [ "$output" = "2.0.3-dev.1" ]
}

@test "failed ls-remote is treated as tag absent (offline keeps old behavior)" {
  printf '#!/usr/bin/env bash\nexit 1\n' > "$STUB_BIN/git"
  run bash "$SCRIPT" 2.0.1-dev.3
  [ "$status" -eq 0 ]
  [ "$output" = "2.0.1-dev.4" ]
}

@test "a stable input still starts its own counter (carry applies to dev bases)" {
  add_tags "1.3.0"
  run bash "$SCRIPT" 1.3.0
  [ "$status" -eq 0 ]
  [ "$output" = "1.3.0-dev.1" ]
}

@test "--validate never consults git" {
  printf '#!/usr/bin/env bash\nexit 42\n' > "$STUB_BIN/git"
  run bash "$SCRIPT" --validate
  [ "$status" -eq 0 ]
  [[ "$output" == "validate OK: "* ]]
}
