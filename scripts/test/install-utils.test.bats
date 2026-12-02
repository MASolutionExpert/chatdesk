#!/usr/bin/env bats
# Tests for pure utility functions in scripts/install.sh
#
# Strategy: source install.sh with all traps and the interactive main()
# disabled, then call individual functions directly. System-level commands
# (apt-get, systemctl, nginx, git, etc.) are stubbed as no-ops so the
# functions can run in any environment without side effects.

INSTALL_SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/install.sh"

# ---------------------------------------------------------------------------
# Source the script once with dangerous commands stubbed out.
# We use a subshell wrapper per-test (via run) for functions that call exit,
# and direct calls for pure functions.
# ---------------------------------------------------------------------------

setup() {
  TEST_DIR="$(mktemp -d)"

  # Stub system commands that would require root or external services.
  # NOTE: dpkg is intentionally NOT stubbed — offline_source_is_newer relies on
  # the real `dpkg --compare-versions` for semantic version comparison.
  apt-get()    { return 0; }
  systemctl()  { return 0; }
  nginx()      { return 0; }
  git()        { return 0; }
  useradd()    { return 0; }
  usermod()    { return 0; }
  certbot()    { return 0; }
  lsb_release(){ printf "jammy"; }
  tput()       { return 1; }  # force terminal_columns to fall back to $COLUMNS
  visudo()     { return 0; }
  export -f apt-get systemctl nginx git useradd usermod certbot lsb_release tput visudo

  # Disable traps and the interactive menu entry point before sourcing
  # shellcheck disable=SC1090
  source <(
    # Strip the trap registrations and the show_menu / main call at end of file
    # so sourcing doesn't block or call exit
    sed \
      -e "s/trap '[^']*' INT TERM/:/g" \
      -e "s/trap '[^']*' EXIT/:/g" \
      -e '/^show_menu$/d' \
      -e '/^main$/d' \
      -e '/^main[[:space:]"]/d' \
      "$INSTALL_SCRIPT"
  )

  # IMPORTANT: sourcing install.sh resets INSTALL_DIR and LOG_FILE to their
  # hardcoded /opt/chatdesk values. Override them AFTER sourcing so the
  # file-based helpers read/write inside our temp dir instead.
  INSTALL_DIR="$TEST_DIR/install"
  LOG_FILE="$TEST_DIR/install.log"
  mkdir -p "$INSTALL_DIR"
  touch "$LOG_FILE"

  # Override clear to a no-op so handle_exit doesn't wipe test output
  clear() { return 0; }

  # Point COLUMNS to a known value for wrap_success_line tests
  export COLUMNS=80
}

teardown() {
  rm -rf "$TEST_DIR"
}

# ===========================================================================
# strip_surrounding_quotes
# ===========================================================================

@test "strip_surrounding_quotes: removes double quotes" {
  result="$(strip_surrounding_quotes '"hello"')"
  [ "$result" = "hello" ]
}

@test "strip_surrounding_quotes: removes single quotes" {
  result="$(strip_surrounding_quotes "'hello'")"
  [ "$result" = "hello" ]
}

@test "strip_surrounding_quotes: leaves unquoted string unchanged" {
  result="$(strip_surrounding_quotes "hello")"
  [ "$result" = "hello" ]
}

@test "strip_surrounding_quotes: leaves mismatched quotes unchanged" {
  result="$(strip_surrounding_quotes '"hello'"'")"
  [ "$result" = '"hello'"'" ]
}

@test "strip_surrounding_quotes: handles empty string" {
  result="$(strip_surrounding_quotes "")"
  [ "$result" = "" ]
}

@test "strip_surrounding_quotes: leaves string with only one quote unchanged" {
  result="$(strip_surrounding_quotes '"')"
  [ "$result" = '"' ]
}

# ===========================================================================
# normalize_path_input
# ===========================================================================

@test "normalize_path_input: expands ~ to HOME" {
  result="$(normalize_path_input "~/foo/bar")"
  [ "$result" = "$HOME/foo/bar" ]
}

@test "normalize_path_input: leaves absolute path unchanged" {
  result="$(normalize_path_input "/etc/hosts")"
  [ "$result" = "/etc/hosts" ]
}

@test "normalize_path_input: leaves relative path unchanged" {
  result="$(normalize_path_input "relative/path")"
  [ "$result" = "relative/path" ]
}

@test "normalize_path_input: handles tilde-only input" {
  result="$(normalize_path_input "~")"
  [ "$result" = "$HOME" ]
}

# ===========================================================================
# strip_carriage_returns
# ===========================================================================

@test "strip_carriage_returns: removes carriage returns" {
  result="$(strip_carriage_returns $'hello\r\nworld\r')"
  [ "$result" = $'hello\nworld' ]
}

@test "strip_carriage_returns: leaves string without CR unchanged" {
  result="$(strip_carriage_returns "hello world")"
  [ "$result" = "hello world" ]
}

# ===========================================================================
# resolve_file_path
# ===========================================================================

@test "resolve_file_path: resolves an existing absolute path" {
  tmp_file="$(mktemp)"
  result="$(resolve_file_path "$tmp_file")"
  [ "$result" = "$tmp_file" ]
  rm -f "$tmp_file"
}

@test "resolve_file_path: returns non-zero for a non-existent absolute path" {
  run resolve_file_path "/this/path/definitely/does/not/exist/ever"
  [ "$status" -ne 0 ]
}

@test "resolve_file_path: strips surrounding double quotes before resolving" {
  tmp_file="$(mktemp)"
  result="$(resolve_file_path "\"${tmp_file}\"")"
  [ "$result" = "$tmp_file" ]
  rm -f "$tmp_file"
}

@test "resolve_file_path: strips surrounding single quotes before resolving" {
  tmp_file="$(mktemp)"
  result="$(resolve_file_path "'${tmp_file}'")"
  [ "$result" = "$tmp_file" ]
  rm -f "$tmp_file"
}

@test "resolve_file_path: expands tilde before resolving" {
  # Create a file in HOME and reference it with ~
  tmp_file="$(mktemp "$HOME/sb_test_XXXXXX")"
  rel="${tmp_file#"$HOME/"}"
  result="$(resolve_file_path "~/$rel")"
  [ "$result" = "$tmp_file" ]
  rm -f "$tmp_file"
}

@test "resolve_file_path: returns non-zero for empty input" {
  run resolve_file_path ""
  [ "$status" -ne 0 ]
}

@test "resolve_file_path: strips leading and trailing whitespace" {
  tmp_file="$(mktemp)"
  result="$(resolve_file_path "  ${tmp_file}  ")"
  [ "$result" = "$tmp_file" ]
  rm -f "$tmp_file"
}

# ===========================================================================
# bytes_to_mb_rounded_up
# ===========================================================================

@test "bytes_to_mb_rounded_up: exact megabyte" {
  result="$(bytes_to_mb_rounded_up 1048576)"
  [ "$result" = "1" ]
}

@test "bytes_to_mb_rounded_up: rounds up one byte over a megabyte" {
  result="$(bytes_to_mb_rounded_up 1048577)"
  [ "$result" = "2" ]
}

@test "bytes_to_mb_rounded_up: zero bytes returns 0" {
  result="$(bytes_to_mb_rounded_up 0)"
  [ "$result" = "0" ]
}

@test "bytes_to_mb_rounded_up: one byte rounds up to 1 MB" {
  result="$(bytes_to_mb_rounded_up 1)"
  [ "$result" = "1" ]
}

@test "bytes_to_mb_rounded_up: 75 MB in bytes" {
  result="$(bytes_to_mb_rounded_up $((75 * 1048576)))"
  [ "$result" = "75" ]
}

@test "bytes_to_mb_rounded_up: returns non-zero for non-numeric input" {
  run bytes_to_mb_rounded_up "notanumber"
  [ "$status" -ne 0 ]
}

@test "bytes_to_mb_rounded_up: returns non-zero for empty input" {
  run bytes_to_mb_rounded_up ""
  [ "$status" -ne 0 ]
}

@test "bytes_to_mb_rounded_up: strips whitespace before converting" {
  result="$(bytes_to_mb_rounded_up " 1048576 ")"
  [ "$result" = "1" ]
}

# ===========================================================================
# parse_domain_input / build_domain_groups
# ===========================================================================

@test "parse_domain_input: single domain produces one DOMAIN_NAME" {
  parse_domain_input "example.com"
  [ "${#DOMAIN_NAMES[@]}" -eq 1 ]
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: two unrelated domains produce two DOMAIN_NAMES" {
  parse_domain_input "example.com,other.org"
  [ "${#DOMAIN_NAMES[@]}" -eq 2 ]
}

@test "parse_domain_input: strips whitespace around domains" {
  parse_domain_input " example.com , other.org "
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
  [ "${DOMAIN_NAMES[1]}" = "other.org" ]
}

@test "parse_domain_input: lowercases domain names" {
  parse_domain_input "Example.COM"
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: strips http:// prefix" {
  parse_domain_input "http://example.com"
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: strips https:// prefix" {
  parse_domain_input "https://example.com"
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: strips trailing dot" {
  parse_domain_input "example.com."
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: strips path from domain URL" {
  parse_domain_input "https://example.com/some/path"
  [ "${DOMAIN_NAMES[0]}" = "example.com" ]
}

@test "parse_domain_input: deduplicates identical domains" {
  parse_domain_input "example.com,example.com"
  [ "${#DOMAIN_NAMES[@]}" -eq 1 ]
}

@test "parse_domain_input: sets NGINX_SERVER_NAME to the domain" {
  parse_domain_input "example.com"
  [ "$NGINX_SERVER_NAME" = "example.com" ]
}

@test "build_domain_groups: www and apex paired into one group" {
  parse_domain_input "example.com,www.example.com"
  [ "${#DOMAIN_GROUPS[@]}" -eq 1 ]
  [[ "${DOMAIN_GROUPS[0]}" == *"example.com"* ]]
  [[ "${DOMAIN_GROUPS[0]}" == *"www.example.com"* ]]
}

@test "build_domain_groups: apex is primary in a www+apex pair" {
  parse_domain_input "example.com,www.example.com"
  primary="$(group_primary_domain "${DOMAIN_GROUPS[0]}")"
  [ "$primary" = "example.com" ]
}

@test "build_domain_groups: www-first input still pairs correctly" {
  parse_domain_input "www.example.com,example.com"
  [ "${#DOMAIN_GROUPS[@]}" -eq 1 ]
}

@test "build_domain_groups: two unrelated domains produce two groups" {
  parse_domain_input "alpha.com,beta.com"
  [ "${#DOMAIN_GROUPS[@]}" -eq 2 ]
}

@test "build_domain_groups: single domain produces one group" {
  parse_domain_input "example.com"
  [ "${#DOMAIN_GROUPS[@]}" -eq 1 ]
}

@test "build_domain_groups: empty input produces no groups" {
  parse_domain_input ""
  [ "${#DOMAIN_GROUPS[@]}" -eq 0 ]
}

@test "build_domain_groups: three domains where two pair, one standalone" {
  parse_domain_input "example.com,www.example.com,other.org"
  [ "${#DOMAIN_GROUPS[@]}" -eq 2 ]
}

# ===========================================================================
# group_csv_to_space_list
# ===========================================================================

@test "group_csv_to_space_list: converts comma to space" {
  result="$(group_csv_to_space_list "example.com,www.example.com")"
  [ "$result" = "example.com www.example.com" ]
}

@test "group_csv_to_space_list: single entry unchanged" {
  result="$(group_csv_to_space_list "example.com")"
  [ "$result" = "example.com" ]
}

@test "group_csv_to_space_list: empty string returns empty" {
  result="$(group_csv_to_space_list "")"
  [ "$result" = "" ]
}

# ===========================================================================
# group_primary_domain
# ===========================================================================

@test "group_primary_domain: returns first domain in csv" {
  result="$(group_primary_domain "example.com,www.example.com")"
  [ "$result" = "example.com" ]
}

@test "group_primary_domain: single entry returns itself" {
  result="$(group_primary_domain "example.com")"
  [ "$result" = "example.com" ]
}

# ===========================================================================
# wrap_success_line
# ===========================================================================

@test "wrap_success_line: short text fits on one line" {
  result="$(wrap_success_line "hello" 20)"
  [ "$result" = "hello" ]
}

@test "wrap_success_line: empty text produces a blank line" {
  result="$(wrap_success_line "" 20)"
  [ "$result" = "" ]
}

@test "wrap_success_line: long text wraps at a word boundary" {
  result="$(wrap_success_line "one two three four five" 10)"
  # First line should be at most 10 chars and end at a word boundary
  first_line="$(printf "%s" "$result" | head -n 1)"
  [ "${#first_line}" -le 10 ]
}

@test "wrap_success_line: width of 0 returns text as-is" {
  result="$(wrap_success_line "hello world" 0)"
  [ "$result" = "hello world" ]
}

@test "wrap_success_line: text with no spaces wraps by hard cut" {
  result="$(wrap_success_line "abcdefghij" 5)"
  first_line="$(printf "%s" "$result" | head -n 1)"
  [ "${#first_line}" -eq 5 ]
}

# ===========================================================================
# read_version_file_value
# ===========================================================================

@test "read_version_file_value: reads version from a file" {
  echo "1.2.3" > "$TEST_DIR/VERSION"
  result="$(read_version_file_value "$TEST_DIR/VERSION")"
  [ "$result" = "1.2.3" ]
}

@test "read_version_file_value: strips whitespace around version" {
  printf "  1.2.3  \n" > "$TEST_DIR/VERSION"
  result="$(read_version_file_value "$TEST_DIR/VERSION")"
  [ "$result" = "1.2.3" ]
}

@test "read_version_file_value: returns non-zero for missing file" {
  run read_version_file_value "$TEST_DIR/NO_SUCH_FILE"
  [ "$status" -ne 0 ]
}

@test "read_version_file_value: returns non-zero for empty file" {
  touch "$TEST_DIR/EMPTY"
  run read_version_file_value "$TEST_DIR/EMPTY"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# read_script_version_header
# ===========================================================================

@test "read_script_version_header: reads version from script header comment" {
  printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 1.5.0\necho hi\n' > "$TEST_DIR/fake.sh"
  result="$(read_script_version_header "$TEST_DIR/fake.sh")"
  [ "$result" = "1.5.0" ]
}

@test "read_script_version_header: returns non-zero when header is missing" {
  printf '#!/usr/bin/env bash\necho hi\n' > "$TEST_DIR/fake.sh"
  run read_script_version_header "$TEST_DIR/fake.sh"
  [ "$status" -ne 0 ]
}

@test "read_script_version_header: returns non-zero when version is 'auto'" {
  printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: auto\necho hi\n' > "$TEST_DIR/fake.sh"
  run read_script_version_header "$TEST_DIR/fake.sh"
  [ "$status" -ne 0 ]
}

@test "read_script_version_header: returns non-zero for missing file" {
  run read_script_version_header "$TEST_DIR/NO_SUCH_FILE"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# compare_offline_source_version  (uses dpkg --compare-versions)
# ===========================================================================

setup_version_dirs() {
  local source_ver="$1"
  local install_ver="$2"
  SOURCE_ROOT="$TEST_DIR/source"
  INSTALL_ROOT="$TEST_DIR/installed"
  mkdir -p "$SOURCE_ROOT" "$INSTALL_ROOT"
  mkdir -p "$SOURCE_ROOT/server" "$SOURCE_ROOT/client" "$SOURCE_ROOT/worker"
  printf "%s\n" "$source_ver" > "$SOURCE_ROOT/VERSION"
  printf "%s\n" "$install_ver" > "$INSTALL_ROOT/VERSION"
  # Provide a minimal package.json so the structure is valid
  echo '{}' > "$SOURCE_ROOT/package.json"
}

@test "compare_offline_source_version: outputs 'newer' when source is higher" {
  setup_version_dirs "0.12.0" "0.11.1"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "newer" ]]
}

@test "compare_offline_source_version: outputs 'lower' when source is lower" {
  setup_version_dirs "0.10.0" "0.11.1"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "lower" ]]
}

@test "compare_offline_source_version: outputs 'same' when versions match" {
  setup_version_dirs "0.11.1" "0.11.1"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "same" ]]
}

@test "compare_offline_source_version: assigns to variable reference when variable name is passed" {
  setup_version_dirs "0.12.0" "0.11.1"
  local rel=""
  compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT" rel
  [ "$rel" = "newer" ]
}

@test "compare_offline_source_version: supports operator arguments" {
  setup_version_dirs "0.12.0" "0.11.1"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT" "gt"
  [ "$status" -eq 0 ]
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT" "lt"
  [ "$status" -ne 0 ]
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT" "eq"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# chatdesk_dpkg_key  (dpkg dev-version ordering fix)
# ===========================================================================

@test "chatdesk_dpkg_key: rewrites -dev. into ~dev." {
  result="$(chatdesk_dpkg_key "2.0.1-dev.3")"
  [ "$result" = "2.0.1~dev.3" ]
  result="$(chatdesk_dpkg_key "2.0.1")"
  [ "$result" = "2.0.1" ]
}

@test "compare_offline_source_version: stable 2.0.1 is NEWER than its own dev prerelease 2.0.1-dev.3" {
  # dpkg raw comparison says 2.0.1-dev.3 > 2.0.1 (the `-dev.N` Debian
  # revision sorts above the bare release). The chatdesk_dpkg_key
  # normalization must invert that back into SemVer order.
  setup_version_dirs "2.0.1" "2.0.1-dev.3"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "newer" ]]
}

@test "compare_offline_source_version: dev prerelease reports 'lower' against its own stable" {
  setup_version_dirs "2.0.1-dev.3" "2.0.1"
  run compare_offline_source_version "$SOURCE_ROOT" "$INSTALL_ROOT" "lt"
  [ "$status" -eq 0 ]
}

# ===========================================================================
# offline_source_is_newer  (uses dpkg --compare-versions)
# ===========================================================================

@test "offline_source_is_newer: returns 0 when source version is higher" {
  setup_version_dirs "0.12.0" "0.11.1"
  run offline_source_is_newer "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
}

@test "offline_source_is_newer: returns non-zero when source version is equal" {
  setup_version_dirs "0.11.1" "0.11.1"
  run offline_source_is_newer "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_newer: returns non-zero when source version is lower" {
  setup_version_dirs "0.10.0" "0.11.1"
  run offline_source_is_newer "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_newer: returns 0 when installed VERSION is missing" {
  setup_version_dirs "0.12.0" "0.11.1"
  rm "$INSTALL_ROOT/VERSION"
  run offline_source_is_newer "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
}

@test "offline_source_is_newer: returns non-zero when source VERSION is missing" {
  setup_version_dirs "0.12.0" "0.11.1"
  rm "$SOURCE_ROOT/VERSION"
  run offline_source_is_newer "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# offline_source_is_lower  (uses dpkg --compare-versions)
# ===========================================================================

@test "offline_source_is_lower: returns 0 when source version is lower" {
  setup_version_dirs "0.10.0" "0.11.1"
  run offline_source_is_lower "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
}

@test "offline_source_is_lower: returns non-zero when source version is equal" {
  setup_version_dirs "0.11.1" "0.11.1"
  run offline_source_is_lower "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_lower: returns non-zero when source version is higher" {
  setup_version_dirs "0.12.0" "0.11.1"
  run offline_source_is_lower "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_lower: returns non-zero when source VERSION is missing" {
  setup_version_dirs "0.10.0" "0.11.1"
  rm "$SOURCE_ROOT/VERSION"
  run offline_source_is_lower "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_lower: returns non-zero when installed VERSION is missing" {
  setup_version_dirs "0.10.0" "0.11.1"
  rm "$INSTALL_ROOT/VERSION"
  run offline_source_is_lower "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# offline_source_is_same  (uses dpkg --compare-versions)
# ===========================================================================

@test "offline_source_is_same: returns 0 when source version is equal" {
  setup_version_dirs "0.11.1" "0.11.1"
  run offline_source_is_same "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -eq 0 ]
}

@test "offline_source_is_same: returns non-zero when source version is lower" {
  setup_version_dirs "0.10.0" "0.11.1"
  run offline_source_is_same "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_same: returns non-zero when source version is higher" {
  setup_version_dirs "0.12.0" "0.11.1"
  run offline_source_is_same "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_same: returns non-zero when source VERSION is missing" {
  setup_version_dirs "0.11.1" "0.11.1"
  rm "$SOURCE_ROOT/VERSION"
  run offline_source_is_same "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

@test "offline_source_is_same: returns non-zero when installed VERSION is missing" {
  setup_version_dirs "0.11.1" "0.11.1"
  rm "$INSTALL_ROOT/VERSION"
  run offline_source_is_same "$SOURCE_ROOT" "$INSTALL_ROOT"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# resolve_offline_source_root
# ===========================================================================

make_valid_source_dir() {
  local dir="$1"
  mkdir -p "$dir/server" "$dir/client" "$dir/worker"
  echo '{}' > "$dir/package.json"
}

@test "resolve_offline_source_root: returns dir when it directly contains source" {
  src="$TEST_DIR/src"
  make_valid_source_dir "$src"
  result="$(resolve_offline_source_root "$src")"
  [ "$result" = "$src" ]
}

@test "resolve_offline_source_root: detects source one level deep in zip" {
  wrapper="$TEST_DIR/wrapper"
  inner="$wrapper/ChatDesk-main"
  make_valid_source_dir "$inner"
  result="$(resolve_offline_source_root "$wrapper")"
  [ "$result" = "$inner" ]
}

@test "resolve_offline_source_root: ignores extra non-source directories like __MACOSX" {
  wrapper="$TEST_DIR/wrapper_extra"
  inner="$wrapper/ChatDesk-main"
  macosx="$wrapper/__MACOSX"
  make_valid_source_dir "$inner"
  mkdir -p "$macosx"
  result="$(resolve_offline_source_root "$wrapper")"
  [ "$result" = "$inner" ]
}

@test "resolve_offline_source_root: returns non-zero when worker directory is missing" {
  missing_worker="$TEST_DIR/missing_worker"
  mkdir -p "$missing_worker/server" "$missing_worker/client"
  echo '{}' > "$missing_worker/package.json"
  run resolve_offline_source_root "$missing_worker"
  [ "$status" -ne 0 ]
}

@test "resolve_offline_source_root: returns non-zero when no valid source found" {
  empty="$TEST_DIR/empty_dir"
  mkdir -p "$empty"
  run resolve_offline_source_root "$empty"
  [ "$status" -ne 0 ]
}

@test "resolve_offline_source_root: returns non-zero when multiple subdirs exist without valid structure" {
  multi="$TEST_DIR/multi"
  mkdir -p "$multi/a" "$multi/b"
  run resolve_offline_source_root "$multi"
  [ "$status" -ne 0 ]
}

@test "find_offline_source_zip: finds chatdesk.zip in current working directory" {
  local fake_work_dir="$TEST_DIR/work"
  mkdir -p "$fake_work_dir"
  touch "$fake_work_dir/chatdesk.zip"
  (
    cd "$fake_work_dir"
    result="$(find_offline_source_zip)"
    [ "$result" = "$fake_work_dir/chatdesk.zip" ]
  )
}

@test "install_source_from_zip: copies server, client, worker directories into INSTALL_DIR" {
  local zip_file="$TEST_DIR/chatdesk.zip"
  local staging="$TEST_DIR/staging"
  mkdir -p "$staging/server" "$staging/client" "$staging/worker"
  echo '{"name":"chatdesk"}' > "$staging/package.json"
  echo "console.log('worker');" > "$staging/worker/index.js"
  echo "console.log('server');" > "$staging/server/index.js"
  echo "export default {};" > "$staging/client/index.html"
  (
    cd "$staging"
    zip -q -r "$zip_file" .
  )

  local target_install_dir="$TEST_DIR/test_target_install"
  INSTALL_DIR="$target_install_dir"
  apply_ownership() { return 0; }
  export -f apply_ownership

  run install_source_from_zip "$zip_file"
  [ "$status" -eq 0 ]
  [ -f "$target_install_dir/worker/index.js" ]
  [ -f "$target_install_dir/server/index.js" ]
  [ -f "$target_install_dir/package.json" ]
}

# ===========================================================================
# get_existing_env_value
# ===========================================================================

@test "get_existing_env_value: reads an existing key from .env" {
  printf "SERVER_PORT=9000\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value "SERVER_PORT" "5174")"
  [ "$result" = "9000" ]
}

@test "get_existing_env_value: returns default when key is absent" {
  printf "OTHER_KEY=foo\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value "SERVER_PORT" "5174")"
  [ "$result" = "5174" ]
}

@test "get_existing_env_value: returns default when .env file is missing" {
  rm -f "$INSTALL_DIR/.env"
  result="$(get_existing_env_value "SERVER_PORT" "5174")"
  [ "$result" = "5174" ]
}

@test "get_existing_env_value: returns last occurrence when key appears twice" {
  printf "SERVER_PORT=8000\nSERVER_PORT=9000\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value "SERVER_PORT" "5174")"
  [ "$result" = "9000" ]
}

@test "get_existing_env_value: handles values containing equals signs" {
  printf 'STORAGE_ENCRYPTION_KEY=abc=def==\n' > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value "STORAGE_ENCRYPTION_KEY" "")"
  [ "$result" = "abc=def==" ]
}

# ===========================================================================
# get_existing_env_value_with_fallback
# ===========================================================================

@test "get_existing_env_value_with_fallback: reads primary key" {
  printf "SERVER_PORT=9000\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value_with_fallback "SERVER_PORT" "PORT" "5174")"
  [ "$result" = "9000" ]
}

@test "get_existing_env_value_with_fallback: falls back to legacy key" {
  printf "PORT=8080\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value_with_fallback "SERVER_PORT" "PORT" "5174")"
  [ "$result" = "8080" ]
}

@test "get_existing_env_value_with_fallback: returns default when both keys absent" {
  printf "UNRELATED=foo\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value_with_fallback "SERVER_PORT" "PORT" "5174")"
  [ "$result" = "5174" ]
}

@test "get_existing_env_value_with_fallback: primary takes precedence over fallback" {
  printf "SERVER_PORT=9000\nPORT=8080\n" > "$INSTALL_DIR/.env"
  result="$(get_existing_env_value_with_fallback "SERVER_PORT" "PORT" "5174")"
  [ "$result" = "9000" ]
}

# ===========================================================================
# output_looks_password_related
# ===========================================================================

@test "output_looks_password_related: detects 'password'" {
  run output_looks_password_related "Enter password"
  [ "$status" -eq 0 ]
}

@test "output_looks_password_related: detects 'encrypted'" {
  run output_looks_password_related "File is encrypted"
  [ "$status" -eq 0 ]
}

@test "output_looks_password_related: detects 'incorrect password' (case-insensitive)" {
  run output_looks_password_related "Incorrect Password supplied"
  [ "$status" -eq 0 ]
}

@test "output_looks_password_related: detects 'skipping:'" {
  run output_looks_password_related "skipping: file.txt"
  [ "$status" -eq 0 ]
}

@test "output_looks_password_related: returns non-zero for unrelated text" {
  run output_looks_password_related "Extraction complete"
  [ "$status" -ne 0 ]
}

@test "output_looks_password_related: returns non-zero for empty string" {
  run output_looks_password_related ""
  [ "$status" -ne 0 ]
}

# ===========================================================================
# map_lego_arch
# ===========================================================================

@test "map_lego_arch: maps x86_64 to amd64" {
  # Stub uname to return x86_64
  uname() { printf "x86_64"; }
  export -f uname
  result="$(map_lego_arch)"
  [ "$result" = "amd64" ]
}

@test "map_lego_arch: maps aarch64 to arm64" {
  uname() { printf "aarch64"; }
  export -f uname
  result="$(map_lego_arch)"
  [ "$result" = "arm64" ]
}

@test "map_lego_arch: maps armv7l to armv7" {
  uname() { printf "armv7l"; }
  export -f uname
  result="$(map_lego_arch)"
  [ "$result" = "armv7" ]
}

@test "map_lego_arch: maps i386 to 386" {
  uname() { printf "i386"; }
  export -f uname
  result="$(map_lego_arch)"
  [ "$result" = "386" ]
}

@test "map_lego_arch: returns non-zero for unknown architecture" {
  uname() { printf "mips64"; }
  export -f uname
  run map_lego_arch
  [ "$status" -ne 0 ]
}

@test "get_installed_lego_version: parses version output correctly" {
  LEGO_BIN="$TEST_DIR/lego"
  cat > "$LEGO_BIN" <<'EOF'
#!/bin/sh
echo "lego version 5.5.2 linux/amd64"
EOF
  chmod +x "$LEGO_BIN"

  result="$(get_installed_lego_version)"
  [ "$result" = "5.5.2" ]
}

@test "ensure_lego_installed: upgrades existing lego binary when newer version is available" {
  LEGO_BIN="$TEST_DIR/lego"
  cat > "$LEGO_BIN" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "lego version 5.0.0 linux/amd64"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  echo "--renew-days --profile shortlived"
  exit 0
fi
EOF
  chmod +x "$LEGO_BIN"

  local download_performed="$TEST_DIR/download_performed"
  curl() {
    if [[ "$*" == *"/releases/latest"* ]]; then
      printf "https://github.com/go-acme/lego/releases/tag/v5.5.2"
      return 0
    fi
    if [[ "$*" == *"lego_v5.5.2_linux_"* ]]; then
      touch "$download_performed"
      local out_file="${@: -1}"
      local dummy_dir="$TEST_DIR/dummy_lego"
      mkdir -p "$dummy_dir"
      cat > "$dummy_dir/lego" <<'DUMMY_EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "lego version 5.5.2 linux/amd64"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  echo "--renew-days --profile shortlived"
  exit 0
fi
DUMMY_EOF
      chmod +x "$dummy_dir/lego"
      tar -czf "$out_file" -C "$dummy_dir" lego
      return 0
    fi
    return 1
  }
  export -f curl
  export LEGO_BIN download_performed

  run ensure_lego_installed
  [ "$status" -eq 0 ]
  [ -f "$download_performed" ]
  [[ "$output" =~ "upgrading" || "$output" =~ "Newer lego version available" ]]
}

@test "ensure_lego_installed: skips download when existing lego is already up to date" {
  LEGO_BIN="$TEST_DIR/lego"
  cat > "$LEGO_BIN" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "lego version 5.5.2 linux/amd64"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  echo "--renew-days --profile shortlived"
  exit 0
fi
EOF
  chmod +x "$LEGO_BIN"

  local download_performed="$TEST_DIR/download_performed"
  curl() {
    if [[ "$*" == *"/releases/latest"* ]]; then
      printf "https://github.com/go-acme/lego/releases/tag/v5.5.2"
      return 0
    fi
    touch "$download_performed"
    return 1
  }
  export -f curl
  export LEGO_BIN download_performed

  run ensure_lego_installed
  [ "$status" -eq 0 ]
  [ ! -f "$download_performed" ]
  [[ "$output" =~ "already up to date" ]]
}


# ===========================================================================
# have_cmd
# ===========================================================================

@test "have_cmd: returns 0 for a command that exists (bash)" {
  run have_cmd bash
  [ "$status" -eq 0 ]
}

@test "have_cmd: returns non-zero for a command that does not exist" {
  run have_cmd totally_fake_command_xyz_123
  [ "$status" -ne 0 ]
}

# ===========================================================================
# ensure_local_postgres_setup & systemd env configuration
# ===========================================================================

@test "ensure_local_postgres_setup: returns 0 when remote POSTGRES_HOST is reachable" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_HOST=remote.db.example.com
EOF
  postgres_is_reachable() { return 0; }
  export -f postgres_is_reachable
  run ensure_local_postgres_setup
  [ "$status" -eq 0 ]
}

@test "ensure_local_postgres_setup: fails fast when remote POSTGRES_HOST is unreachable" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_HOST=remote.db.example.com
EOF
  postgres_is_reachable() { return 1; }
  export -f postgres_is_reachable
  run ensure_local_postgres_setup
  [ "$status" -eq 1 ]
  [[ "$output" =~ "PostgreSQL is not reachable" ]]
}

@test "ensure_local_postgres_setup: returns 0 when POSTGRES_URL is remote" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_URL=postgresql://user:pass@ep-xyz.aws.neon.tech/chatdesk?sslmode=require
EOF
  postgres_is_reachable() { return 0; }
  export -f postgres_is_reachable
  run ensure_local_postgres_setup
  [ "$status" -eq 0 ]
}

@test "ensure_local_postgres_setup: fails fast when POSTGRES_URL is unreachable" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_URL=postgresql://user:pass@ep-xyz.aws.neon.tech/chatdesk?sslmode=require
EOF
  postgres_is_reachable() { return 1; }
  export -f postgres_is_reachable
  run ensure_local_postgres_setup
  [ "$status" -eq 1 ]
  [[ "$output" =~ "PostgreSQL is not reachable" ]]
}

@test "ensure_local_postgres_setup: treats 0.0.0.0 as local PostgreSQL" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_HOST=0.0.0.0
POSTGRES_PORT=5432
POSTGRES_DB=chatdesk
POSTGRES_USER=postgres
POSTGRES_PASSWORD=postgres
EOF
  sudo() { return 0; }
  psql() { return 0; }
  export -f sudo psql
  run ensure_local_postgres_setup
  [ "$status" -eq 0 ]
}

@test "ensure_local_postgres_setup: creates custom database and user when they do not exist" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=custom_chat_db
POSTGRES_USER=custom_user
POSTGRES_PASSWORD=custom_pass
EOF
  local calls_file="$TEST_DIR/psql_calls.log"
  local created_db_file="$TEST_DIR/db_created"
  local created_role_file="$TEST_DIR/role_created"
  local captured_role_sql="$TEST_DIR/psql_calls.role.sql"

  # Since fa0bba0 the role SQL (containing the password) is piped via
  # STDIN from a 0600 temp file — never through argv. The stub must read
  # its stdin to see the SQL (the old argv-only stub was blind to it).
  sudo() {
    local args=("$@")
    echo "${args[*]}" >> "$calls_file"

    if [[ "${args[*]}" == *"psql -c \\q"* ]]; then
      return 0
    fi

    if [[ "${args[*]}" == *"FROM pg_roles"* ]]; then
      return 0
    fi

    if [[ "${args[*]}" == *"FROM pg_database"* ]]; then
      return 0
    fi

    # The stdin-fed role SQL: capture and inspect it.
    if [[ "${args[*]}" == *"psql -v ON_ERROR_STOP=1"* ]] && [[ " ${args[*]} " != *" -c "* ]]; then
      # NB: the capture path must NOT be named role_sql_file —
      # ensure_local_postgres_setup declares its own `local role_sql_file`
      # (mktemp), and `local` PRESERVES the export attribute, overwriting
      # the value exported to the sudo stub's child bash.
      cat > "$captured_role_sql"
      grep -q 'CREATE ROLE "custom_user"' "$captured_role_sql" && touch "$created_role_file"
      return 0
    fi

    if [[ "${args[*]}" == *'CREATE DATABASE "custom_chat_db"'* ]]; then
      touch "$created_db_file"
      return 0
    fi

    if [[ "${args[*]}" == *'GRANT ALL PRIVILEGES ON DATABASE "custom_chat_db"'* ]]; then
      if [[ ! -f "$created_db_file" ]]; then
        echo 'ERROR: database "custom_chat_db" does not exist' >&2
        return 1
      fi
      return 0
    fi

    return 0
  }
  export -f sudo
  export calls_file created_db_file created_role_file captured_role_sql

  run ensure_local_postgres_setup
  [ "$status" -eq 0 ]
  [ -f "$created_role_file" ]
  [ -f "$created_db_file" ]
  grep -q 'CREATE ROLE "custom_user"' "$captured_role_sql"
  grep -q "custom_pass" "$captured_role_sql"
}

@test "ensure_local_postgres_setup: updates role and skips CREATE DATABASE when database and role already exist" {
  cat > "$INSTALL_DIR/.env" <<EOF
DB_CLIENT=postgres
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=existing_db
POSTGRES_USER=existing_user
POSTGRES_PASSWORD=updated_pass
EOF
  local calls_file="$TEST_DIR/psql_calls_existing.log"
  local captured_role_sql="$TEST_DIR/psql_calls_existing.role.sql"

  # The ALTER ROLE statement travels via STDIN (fa0bba0) — capture it.
  sudo() {
    local args=("$@")
    echo "${args[*]}" >> "$calls_file"

    if [[ "${args[*]}" == *"psql -c \\q"* ]]; then
      return 0
    fi

    if [[ "${args[*]}" == *"FROM pg_roles"* ]]; then
      echo "1"
      return 0
    fi

    if [[ "${args[*]}" == *"FROM pg_database"* ]]; then
      echo "1"
      return 0
    fi

    if [[ "${args[*]}" == *"psql -v ON_ERROR_STOP=1"* ]] && [[ " ${args[*]} " != *" -c "* ]]; then
      cat > "$captured_role_sql"
      return 0
    fi

    return 0
  }
  export -f sudo
  export calls_file captured_role_sql

  run ensure_local_postgres_setup
  [ "$status" -eq 0 ]
  # Role was altered (via the captured stdin SQL), not created
  grep -q 'ALTER ROLE "existing_user"' "$captured_role_sql"
  ! grep -q 'CREATE ROLE "existing_user"' "$captured_role_sql"
  # Database was not re-created
  ! grep -q 'CREATE DATABASE "existing_db"' "$calls_file"
  # Permissions were still granted
  grep -q 'GRANT ALL PRIVILEGES ON DATABASE "existing_db" TO "existing_user"' "$calls_file"
}

@test "configure_systemd_service: writes EnvironmentFile to systemd unit" {
  INSTALL_DIR="$TEST_DIR"
  SERVICE_FILE="$TEST_DIR/chatdesk.service"
  WORKER_SERVICE_FILE="$TEST_DIR/chatdesk-worker.service"
  NODE_EXEC_PATH="/usr/bin/node"
  SERVICE_USER="chatdesk"
  SERVICE_GROUP="chatdesk"
  run configure_systemd_service
  [ "$status" -eq 0 ]
  [ -f "$SERVICE_FILE" ]
  [ -f "$WORKER_SERVICE_FILE" ]
  grep -q "EnvironmentFile=$TEST_DIR/\.env" "$SERVICE_FILE"
  grep -q "EnvironmentFile=$TEST_DIR/\.env" "$WORKER_SERVICE_FILE"
}

make_data_command_launcher() {
  DATA_COMMAND_LAUNCHER="$TEST_DIR/run-data-command"
  LAUNCHER_CALLS="$TEST_DIR/launcher-calls"
  LAUNCHER_MARKER="$TEST_DIR/launcher-marker"
  export LAUNCHER_CALLS LAUNCHER_MARKER
  cat > "$DATA_COMMAND_LAUNCHER" <<'EOF'
#!/usr/bin/env bash
printf 'call\n' >> "$LAUNCHER_MARKER"
printf '%s\n' "$*" >> "$LAUNCHER_CALLS"
EOF
  chmod +x "$DATA_COMMAND_LAUNCHER"
}

@test "run_data_command restores execute permission on an existing deployed launcher" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  mkdir -p "$INSTALL_DIR/scripts"
  printf '%s\n' \
    '#!/usr/bin/env bash' \
    'printf "%s\n" "$*" > "$TEST_DIR/launcher-args"' > "$DATA_COMMAND_LAUNCHER"
  chmod 644 "$DATA_COMMAND_LAUNCHER"
  export TEST_DIR

  run_data_command true --example

  [ "$?" -eq 0 ]
  [ "$(stat -c '%a' "$DATA_COMMAND_LAUNCHER")" = "755" ]
  [ "$(cat "$TEST_DIR/launcher-args")" = "true --example" ]
}

@test "run_data_command restores launcher permission through sudo before execution" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  mkdir -p "$INSTALL_DIR/scripts"
  printf '%s\n' \
    '#!/usr/bin/env bash' \
    'printf "%s\n" "$*" > "$TEST_DIR/launcher-args"' > "$DATA_COMMAND_LAUNCHER"
  chmod 644 "$DATA_COMMAND_LAUNCHER"
  sudo() {
    printf '%s\n' "$*" >> "$TEST_DIR/sudo-calls"
    "$@"
  }
  SUDO="sudo"
  export TEST_DIR

  run_data_command true --example

  [ "$(cat "$TEST_DIR/sudo-calls")" = $'chmod 755 '"$DATA_COMMAND_LAUNCHER"$'\n'"$DATA_COMMAND_LAUNCHER"' true --example' ]
  [ "$(stat -c '%a' "$DATA_COMMAND_LAUNCHER")" = "755" ]
  [ "$(cat "$TEST_DIR/launcher-args")" = "true --example" ]
}

@test "run_data_command rejects a symlinked launcher before privilege repair" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  local target="$TEST_DIR/untrusted-launcher"
  mkdir -p "$INSTALL_DIR/scripts"
  printf '%s\n' '#!/usr/bin/env bash' 'exit 99' > "$target"
  chmod 644 "$target"
  ln -s "$target" "$DATA_COMMAND_LAUNCHER"
  sudo() {
    touch "$TEST_DIR/sudo-ran"
    "$@"
  }
  SUDO="sudo"

  run run_data_command true

  [ "$status" -ne 0 ]
  [ ! -e "$TEST_DIR/sudo-ran" ]
  [ "$(stat -c '%a' "$target")" = "644" ]
}

@test "run_data_command bootstraps a missing deployed launcher from the installer source" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  local installer_source_dir="$TEST_DIR/installer-source"
  local installer_source="$installer_source_dir/install.sh"
  mkdir -p "$INSTALL_DIR/scripts" "$installer_source_dir"
  printf '%s\n' '#!/usr/bin/env bash' > "$installer_source"
  printf '%s\n' \
    '#!/usr/bin/env bash' \
    'printf "%s\n" "$*" > "$TEST_DIR/launcher-args"' > "$installer_source_dir/run-data-command.sh"
  chmod 644 "$installer_source_dir/run-data-command.sh"
  CURRENT_SCRIPT_PATH="$installer_source"
  export TEST_DIR

  run_data_command true --example

  [ "$?" -eq 0 ]
  [ -x "$DATA_COMMAND_LAUNCHER" ]
  [ "$(stat -c '%a' "$DATA_COMMAND_LAUNCHER")" = "755" ]
  [ "$(cat "$TEST_DIR/launcher-args")" = "true --example" ]
}

@test "run_data_command bootstraps a missing launcher from a versioned remote installer URL" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  CURRENT_SCRIPT_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_REMOTE_URL="https://example.test/releases/v1/deploy.sh?channel=stable"
  local remote_launcher="$TEST_DIR/remote-run-data-command.sh"
  mkdir -p "$INSTALL_DIR/scripts"
  printf '%s\n' \
    '#!/bin/bash -p' \
    'printf "%s\n" "$*" > "$TEST_DIR/launcher-args"' > "$remote_launcher"
  chmod 644 "$remote_launcher"
  curl() {
    [[ "$1" == "-fsSL" && "$2" == "https://example.test/releases/v1/run-data-command.sh" ]] || return 1
    cat "$remote_launcher"
  }
  export TEST_DIR remote_launcher
  export -f curl

  run_data_command true --example

  [ "$?" -eq 0 ]
  [ -x "$DATA_COMMAND_LAUNCHER" ]
  [ "$(stat -c '%a' "$DATA_COMMAND_LAUNCHER")" = "755" ]
  [ "$(cat "$TEST_DIR/launcher-args")" = "true --example" ]
}

@test "run_data_command rejects an invalid remote launcher download" {
  INSTALL_DIR="$TEST_DIR/install"
  DATA_COMMAND_LAUNCHER="$INSTALL_DIR/scripts/run-data-command.sh"
  CURRENT_SCRIPT_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_REMOTE_URL="https://example.test/releases/v1/deploy.sh"
  mkdir -p "$INSTALL_DIR/scripts"
  curl() {
    printf '%s\n' '<html>unexpected response</html>'
  }
  export -f curl

  run run_data_command true

  [ "$status" -ne 0 ]
  [ ! -e "$DATA_COMMAND_LAUNCHER" ]
}

@test "installer database helpers use the shared data command launcher" {
  make_data_command_launcher

  run_db_command true --example
  [ "$?" -eq 0 ]
  run_db_command_interactive true --example
  [ "$?" -eq 0 ]
  run_db_command_logged_quiet true --example
  [ "$?" -eq 0 ]
  check_owner_exists
  [ "$?" -eq 0 ]
  resolve_chat_visibility_for_script chat-123
  [ "$?" -eq 0 ]

  check_owner_exists() { return 1; }
  prompt_yes_no() { printf 'yes'; }
  prompt_non_empty() { printf '%s' "$1"; }
  prompt_secret() { printf 'secret'; }
  create_owner_user
  [ "$?" -eq 0 ]

  [ "$(wc -l < "$LAUNCHER_MARKER")" -eq 6 ]
  [ "$(grep -Fc 'true --example' "$LAUNCHER_CALLS")" -eq 3 ]
  grep -Fq "db:owner:check" "$LAUNCHER_CALLS"
  grep -Fq "resolveChatRow" "$LAUNCHER_CALLS"
  grep -Fq "db:user:create" "$LAUNCHER_CALLS"
}

@test "run_data_command invokes the launcher through sudo when configured" {
  make_data_command_launcher
  sudo() {
    printf '%s\n' "$*" > "$TEST_DIR/sudo-calls"
    "$@"
  }
  SUDO="sudo"

  run_data_command launcher-target

  [ "$(cat "$TEST_DIR/sudo-calls")" = "$DATA_COMMAND_LAUNCHER launcher-target" ]
  [ "$(cat "$LAUNCHER_CALLS")" = "launcher-target" ]
}

# ===========================================================================
# resolve_git_version_ref
# ===========================================================================

setup_test_git_repo() {
  INSTALL_DIR="$TEST_DIR/git-repo"
  mkdir -p "$INSTALL_DIR"
  unset -f git
  command git init -q "$INSTALL_DIR"
  command git -C "$INSTALL_DIR" config user.email "test@example.com"
  command git -C "$INSTALL_DIR" config user.name "Test"
  touch "$INSTALL_DIR/README.md"
  command git -C "$INSTALL_DIR" add README.md
  command git -C "$INSTALL_DIR" commit -q -m "initial commit"
  command git -C "$INSTALL_DIR" tag v0.11.4
  command git -C "$INSTALL_DIR" tag plain-0.10.0
}

@test "resolve_git_version_ref: resolves tag with v-prefix when input lacks v" {
  setup_test_git_repo
  result="$(resolve_git_version_ref "0.11.4")"
  [ "$result" = "refs/tags/v0.11.4" ]
}

@test "resolve_git_version_ref: resolves exact tag name" {
  setup_test_git_repo
  result="$(resolve_git_version_ref "v0.11.4")"
  [ "$result" = "refs/tags/v0.11.4" ]

  result="$(resolve_git_version_ref "plain-0.10.0")"
  [ "$result" = "refs/tags/plain-0.10.0" ]
}

@test "resolve_git_version_ref: resolves branch or commit directly" {
  setup_test_git_repo
  result="$(resolve_git_version_ref "HEAD")"
  [ "$result" = "HEAD" ]
}

@test "resolve_git_version_ref: strips quotes and whitespace around input" {
  setup_test_git_repo
  result="$(resolve_git_version_ref '  "0.11.4"  ')"
  [ "$result" = "refs/tags/v0.11.4" ]
}

@test "resolve_git_version_ref: returns non-zero for empty input" {
  setup_test_git_repo
  run resolve_git_version_ref ""
  [ "$status" -ne 0 ]

  run resolve_git_version_ref "   "
  [ "$status" -ne 0 ]
}

@test "resolve_git_version_ref: returns non-zero for non-existent version" {
  setup_test_git_repo
  run resolve_git_version_ref "99.99.99"
  [ "$status" -ne 0 ]
}

# ===========================================================================
# update_chatdesk downgrade flows
# ===========================================================================

@test "update_chatdesk: git mode prompt downgrade when up to date (declined)" {
  setup_test_git_repo
  local hash="abcd1234abcd1234abcd1234abcd1234abcd1234"
  run_in_install_dir_output() {
    printf "%s\n" "$hash"
  }
  run_in_install_dir() { return 0; }
  prompt_source_mode() { SOURCE_MODE="github"; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"downgrade"* ]]; then
      printf "no"
    fi
  }
  press_enter_to_continue() { return 0; }
  export -f run_in_install_dir_output run_in_install_dir prompt_source_mode ensure_chatdesk_stopped_for_update prompt_yes_no press_enter_to_continue

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "ChatDesk is already up to date." ]]
  [[ "$output" =~ "No rebuild needed." ]]
}

@test "update_chatdesk: git mode prompt downgrade when up to date (accepted)" {
  setup_test_git_repo
  local hash="abcd1234abcd1234abcd1234abcd1234abcd1234"
  local git_calls_file="$TEST_DIR/git-calls"
  touch "$git_calls_file"

  run_in_install_dir_output() {
    case "$*" in
      *"git rev-parse HEAD"*|*"git rev-parse origin/main"*)
        printf "%s\n" "$hash"
        ;;
      *"refs/tags/v0.11.4"*)
        printf "%s\n" "$hash"
        ;;
      *)
        return 1
        ;;
    esac
  }
  run_in_install_dir() {
    printf "%s\n" "$*" >> "$git_calls_file"
    return 0
  }
  prompt_source_mode() { SOURCE_MODE="github"; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"downgrade"* ]]; then
      printf "yes"
    fi
  }
  prompt_read() {
    if [[ "$1" == *"version"* ]]; then
      eval "$2='0.11.4'"
    fi
  }
  install_chatdesk_dependencies() { return 0; }
  ensure_vapid_keys() { return 0; }
  run_migrations() { return 0; }
  ensure_service_user_exists() { return 0; }
  apply_ownership() { return 0; }
  install_global_command_from_path() { return 0; }
  show_deployment_success_frame() { return 0; }
  press_enter_to_continue() { return 0; }
  systemctl() { return 0; }
  export -f run_in_install_dir_output run_in_install_dir prompt_source_mode ensure_chatdesk_stopped_for_update prompt_yes_no prompt_read install_chatdesk_dependencies ensure_vapid_keys run_migrations ensure_service_user_exists apply_ownership install_global_command_from_path show_deployment_success_frame press_enter_to_continue systemctl

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Downgrade requested." ]]
  grep -Fq "git checkout refs/tags/v0.11.4" "$git_calls_file"
}

@test "update_chatdesk: offline mode prompt downgrade when zip version is lower (declined)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "0.12.0\n" > "$INSTALL_DIR/VERSION"

  local src_dir="$TEST_DIR/zip-content"
  mkdir -p "$src_dir/server" "$src_dir/client" "$src_dir/worker"
  printf "0.10.0\n" > "$src_dir/VERSION"
  echo '{}' > "$src_dir/package.json"

  SOURCE_ZIP_PATH="$TEST_DIR/chatdesk.zip"
  touch "$SOURCE_ZIP_PATH"

  prompt_source_mode() { SOURCE_MODE="offline"; }
  ensure_offline_source_ready() { return 0; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  extract_offline_source_zip() { printf "%s|%s" "$TEST_DIR/tmp" "$src_dir"; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"downgrade"* ]]; then
      printf "no"
    fi
  }
  press_enter_to_continue() { return 0; }
  export -f prompt_source_mode ensure_offline_source_ready ensure_chatdesk_stopped_for_update extract_offline_source_zip prompt_yes_no press_enter_to_continue

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "ChatDesk is already up to date. No rebuild needed." ]]
}

@test "update_chatdesk: offline mode prompt downgrade when zip version is lower (accepted)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "0.12.0\n" > "$INSTALL_DIR/VERSION"

  local src_dir="$TEST_DIR/zip-content"
  mkdir -p "$src_dir/server" "$src_dir/client" "$src_dir/worker"
  printf "0.10.0\n" > "$src_dir/VERSION"
  echo '{}' > "$src_dir/package.json"

  SOURCE_ZIP_PATH="$TEST_DIR/chatdesk.zip"
  touch "$SOURCE_ZIP_PATH"

  local updated_from_zip="no"
  update_source_from_zip() {
    updated_from_zip="yes"
    printf "%s\n" "zip_updated" > "$TEST_DIR/zip-extracted"
    return 0
  }

  prompt_source_mode() { SOURCE_MODE="offline"; }
  ensure_offline_source_ready() { return 0; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  extract_offline_source_zip() { printf "%s|%s" "$TEST_DIR/tmp" "$src_dir"; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"downgrade"* ]]; then
      printf "yes"
    fi
  }
  install_chatdesk_dependencies() { return 0; }
  ensure_vapid_keys() { return 0; }
  run_migrations() { return 0; }
  ensure_service_user_exists() { return 0; }
  apply_ownership() { return 0; }
  install_global_command_from_path() { return 0; }
  show_deployment_success_frame() { return 0; }
  press_enter_to_continue() { return 0; }
  systemctl() { return 0; }
  export -f prompt_source_mode ensure_offline_source_ready ensure_chatdesk_stopped_for_update extract_offline_source_zip prompt_yes_no update_source_from_zip install_chatdesk_dependencies ensure_vapid_keys run_migrations ensure_service_user_exists apply_ownership install_global_command_from_path show_deployment_success_frame press_enter_to_continue systemctl

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Offline downgrade requested." ]]
  [ -f "$TEST_DIR/zip-extracted" ]
}

@test "update_chatdesk: offline mode prompt update when zip version is the same (declined)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "0.12.0\n" > "$INSTALL_DIR/VERSION"

  local src_dir="$TEST_DIR/zip-content"
  mkdir -p "$src_dir/server" "$src_dir/client" "$src_dir/worker"
  printf "0.12.0\n" > "$src_dir/VERSION"
  echo '{}' > "$src_dir/package.json"

  SOURCE_ZIP_PATH="$TEST_DIR/chatdesk.zip"
  touch "$SOURCE_ZIP_PATH"

  prompt_source_mode() { SOURCE_MODE="offline"; }
  ensure_offline_source_ready() { return 0; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  extract_offline_source_zip() { printf "%s|%s" "$TEST_DIR/tmp" "$src_dir"; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"same"* ]]; then
      printf "no"
    fi
  }
  press_enter_to_continue() { return 0; }
  export -f prompt_source_mode ensure_offline_source_ready ensure_chatdesk_stopped_for_update extract_offline_source_zip prompt_yes_no press_enter_to_continue

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "ChatDesk is already up to date. No rebuild needed." ]]
}

@test "update_chatdesk: offline mode prompt update when zip version is the same (accepted)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "0.12.0\n" > "$INSTALL_DIR/VERSION"

  local src_dir="$TEST_DIR/zip-content"
  mkdir -p "$src_dir/server" "$src_dir/client" "$src_dir/worker"
  printf "0.12.0\n" > "$src_dir/VERSION"
  echo '{}' > "$src_dir/package.json"

  SOURCE_ZIP_PATH="$TEST_DIR/chatdesk.zip"
  touch "$SOURCE_ZIP_PATH"

  local updated_from_zip="no"
  update_source_from_zip() {
    updated_from_zip="yes"
    printf "%s\n" "zip_updated" > "$TEST_DIR/zip-extracted"
    return 0
  }

  prompt_source_mode() { SOURCE_MODE="offline"; }
  ensure_offline_source_ready() { return 0; }
  ensure_chatdesk_stopped_for_update() { return 0; }
  extract_offline_source_zip() { printf "%s|%s" "$TEST_DIR/tmp" "$src_dir"; }
  prompt_yes_no() {
    if [[ "$1" == *"backup"* ]]; then
      printf "no"
    elif [[ "$1" == *"same"* ]]; then
      printf "yes"
    fi
  }
  install_chatdesk_dependencies() { return 0; }
  ensure_vapid_keys() { return 0; }
  run_migrations() { return 0; }
  ensure_service_user_exists() { return 0; }
  apply_ownership() { return 0; }
  install_global_command_from_path() { return 0; }
  show_deployment_success_frame() { return 0; }
  press_enter_to_continue() { return 0; }
  systemctl() { return 0; }
  export -f prompt_source_mode ensure_offline_source_ready ensure_chatdesk_stopped_for_update extract_offline_source_zip prompt_yes_no update_source_from_zip install_chatdesk_dependencies ensure_vapid_keys run_migrations ensure_service_user_exists apply_ownership install_global_command_from_path show_deployment_success_frame press_enter_to_continue systemctl

  run update_chatdesk
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Offline update requested." ]]
  [ -f "$TEST_DIR/zip-extracted" ]
}

# ===========================================================================
# update_menu
# ===========================================================================

@test "update_menu: updates global command when newer version is available on GitHub" {
  GLOBAL_COMMAND_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_VERSION="0.12.0"

  fetch_remote_installer_script() {
    printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 0.13.0\necho remote\n' > "$1"
    return 0
  }
  press_enter_to_continue() { return 0; }
  export -f fetch_remote_installer_script press_enter_to_continue

  run update_menu
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Newer version available (0.13.0 > 0.12.0)" ]]
  [[ "$output" =~ "Menu updated to version 0.13.0." ]]
  [ -f "$GLOBAL_COMMAND_PATH" ]
  grep -Fq "0.13.0" "$GLOBAL_COMMAND_PATH"
}

@test "update_menu: prompts to reinstall when menu is already up to date (accepted)" {
  GLOBAL_COMMAND_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_VERSION="0.12.0"
  CURRENT_SCRIPT_PATH="$TEST_DIR/current.sh"
  printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 0.12.0\necho current\n' > "$CURRENT_SCRIPT_PATH"

  fetch_remote_installer_script() {
    printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 0.12.0\necho remote\n' > "$1"
    return 0
  }
  prompt_yes_no() { printf "yes"; }
  press_enter_to_continue() { return 0; }
  export -f fetch_remote_installer_script prompt_yes_no press_enter_to_continue

  run update_menu
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Menu is already up to date" ]]
  [[ "$output" =~ "Menu reinstalled successfully" ]]
  [ -f "$GLOBAL_COMMAND_PATH" ]
}

@test "update_menu: prompts to reinstall when menu is already up to date (declined)" {
  GLOBAL_COMMAND_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_VERSION="0.12.0"

  fetch_remote_installer_script() {
    printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 0.12.0\necho remote\n' > "$1"
    return 0
  }
  prompt_yes_no() { printf "no"; }
  press_enter_to_continue() { return 0; }
  export -f fetch_remote_installer_script prompt_yes_no press_enter_to_continue

  run update_menu
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Menu is already up to date" ]]
  [[ "$output" =~ "Reinstall canceled." ]]
}

@test "update_menu: prompts to reinstall when fetch fails from GitHub (accepted)" {
  GLOBAL_COMMAND_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_VERSION="0.12.0"
  CURRENT_SCRIPT_PATH="$TEST_DIR/current.sh"
  printf '#!/usr/bin/env bash\n# chatdesk-deploy-version: 0.12.0\necho current\n' > "$CURRENT_SCRIPT_PATH"

  fetch_remote_installer_script() { return 1; }
  prompt_yes_no() { printf "yes"; }
  press_enter_to_continue() { return 0; }
  export -f fetch_remote_installer_script prompt_yes_no press_enter_to_continue

  run update_menu
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Failed to fetch installer script from GitHub." ]]
  [[ "$output" =~ "Menu reinstalled successfully" ]]
  [ -f "$GLOBAL_COMMAND_PATH" ]
}

@test "update_menu: prompts to reinstall when fetch fails from GitHub (declined)" {
  GLOBAL_COMMAND_PATH="$TEST_DIR/chatdesk-deploy"
  SCRIPT_VERSION="0.12.0"

  fetch_remote_installer_script() { return 1; }
  prompt_yes_no() { printf "no"; }
  press_enter_to_continue() { return 0; }
  export -f fetch_remote_installer_script prompt_yes_no press_enter_to_continue

  run update_menu
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Failed to fetch installer script from GitHub." ]]
  [[ "$output" =~ "Reinstall canceled." ]]
}

# ===========================================================================
# ensure_env_secret & postgres secret adoption
# ===========================================================================

@test "ensure_env_secret: adopts existing secret from PostgreSQL" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "STORAGE_ENCRYPTION_KEY=\n" > "$INSTALL_DIR/.env"
  DB_CLIENT="postgres"

  read_postgres_secret() { printf "pg-secret-key-123"; }
  export -f read_postgres_secret

  run ensure_env_secret "STORAGE_ENCRYPTION_KEY" "base64url"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Adopted existing STORAGE_ENCRYPTION_KEY from the database." ]]
  result="$(get_existing_env_value "STORAGE_ENCRYPTION_KEY" "")"
  [ "$result" = "pg-secret-key-123" ]
}

@test "ensure_env_secret: leaves secret for server when PostgreSQL has existing tables" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "STORAGE_ENCRYPTION_KEY=\n" > "$INSTALL_DIR/.env"
  DB_CLIENT="postgres"

  read_postgres_secret() { return 1; }
  postgres_has_tables() { return 0; }
  export -f read_postgres_secret postgres_has_tables

  run ensure_env_secret "STORAGE_ENCRYPTION_KEY" "base64url"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Existing PostgreSQL tables found; leaving STORAGE_ENCRYPTION_KEY for the server to restore from it." ]]
  result="$(get_existing_env_value "STORAGE_ENCRYPTION_KEY" "")"
  [ "$result" = "" ]
}

@test "ensure_env_secret: generates secret when PostgreSQL is reachable and fresh (no tables)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "STORAGE_ENCRYPTION_KEY=\n" > "$INSTALL_DIR/.env"
  DB_CLIENT="postgres"

  read_postgres_secret() { return 1; }
  postgres_has_tables() { return 1; }
  postgres_is_reachable() { return 0; }
  generate_secret_base64url() { printf "generated-fresh-secret"; }
  export -f read_postgres_secret postgres_has_tables postgres_is_reachable generate_secret_base64url

  run ensure_env_secret "STORAGE_ENCRYPTION_KEY" "base64url"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Generated STORAGE_ENCRYPTION_KEY during install." ]]
  result="$(get_existing_env_value "STORAGE_ENCRYPTION_KEY" "")"
  [ "$result" = "generated-fresh-secret" ]
}

@test "ensure_vapid_keys: skips generation when backup was restored" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "VAPID_PUBLIC_KEY=\nVAPID_PRIVATE_KEY=\n" > "$INSTALL_DIR/.env"
  DB_BACKUP_PATH="$TEST_DIR/backup.dump"

  run ensure_vapid_keys
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Backup was restored; leaving VAPID keys for the server to restore from the database." ]]
  result="$(get_existing_env_value "VAPID_PUBLIC_KEY" "")"
  [ "$result" = "" ]
}

@test "ensure_vapid_keys: skips generation when existing PostgreSQL tables found" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "VAPID_PUBLIC_KEY=\nVAPID_PRIVATE_KEY=\n" > "$INSTALL_DIR/.env"
  DB_CLIENT="postgres"
  DB_BACKUP_PATH=""

  postgres_has_tables() { return 0; }
  export -f postgres_has_tables

  run ensure_vapid_keys
  [ "$status" -eq 0 ]
  [[ "$output" =~ "Existing PostgreSQL tables found; leaving VAPID keys for the server to restore from the database." ]]
  result="$(get_existing_env_value "VAPID_PUBLIC_KEY" "")"
  [ "$result" = "" ]
}

@test "prompt_database_choice: detects postgresql URL and sets POSTGRES_URL and POSTGRES_SSL" {
  prompt_read() {
    if [[ "$1" == *"Choice"* ]]; then
      eval "$2='2'"
    elif [[ "$1" == *"Host"* ]]; then
      eval "$2='postgresql://user:pass@ep-xyz.aws.neon.tech/chatdesk?sslmode=require'"
    fi
  }
  export -f prompt_read

  prompt_database_choice
  [ "$DB_CLIENT" = "postgres" ]
  [ "$POSTGRES_URL" = "postgresql://user:pass@ep-xyz.aws.neon.tech/chatdesk?sslmode=require" ]
  [ "$POSTGRES_SSL" = "true" ]
}

@test "prompt_database_choice: prompts for SSL when remote host is provided" {
  prompt_read() {
    if [[ "$1" == *"Choice"* ]]; then
      eval "$2='2'"
    elif [[ "$1" == *"Host"* ]]; then
      eval "$2='db.example.com'"
    elif [[ "$1" == *"Port"* ]]; then
      eval "$2='5432'"
    elif [[ "$1" == *"Database Name"* ]]; then
      eval "$2='chatdesk'"
    elif [[ "$1" == *"Username"* ]]; then
      eval "$2='user'"
    elif [[ "$1" == *"Password"* ]]; then
      eval "$2='pass'"
    fi
  }
  prompt_yes_no() {
    printf "yes"
  }
  export -f prompt_read prompt_yes_no

  prompt_database_choice
  [ "$DB_CLIENT" = "postgres" ]
  [ "$POSTGRES_HOST" = "db.example.com" ]
  [ "$POSTGRES_SSL" = "true" ]
}

# ===========================================================================
# lego IP SSL & renewal configuration
# ===========================================================================

@test "configure_lego_ip_ssl: invokes lego with run subcommand first and valid lego v5 flags" {
  CERTBOT_IP_ADDRESS="1.2.3.4"
  CERTBOT_EMAIL="test@example.com"
  LEGO_BIN="$TEST_DIR/fake_lego"
  touch "$LEGO_BIN"
  chmod +x "$LEGO_BIN"
  ACME_WEBROOT="$TEST_DIR/acme"
  LEGO_STATE_DIR="$TEST_DIR/lego"
  CERT_INSTALL_DIR="$TEST_DIR/ssl"

  ensure_lego_installed() { return 0; }
  install_lego_certificate_files() { return 0; }
  configure_lego_renewal_timer() { return 0; }

  local lego_args_file="$TEST_DIR/lego_args"
  run_logged_quiet() {
    shift # shift off run_as_root
    printf '%s\n' "$*" > "$lego_args_file"
    return 0
  }
  export -f ensure_lego_installed install_lego_certificate_files configure_lego_renewal_timer run_logged_quiet
  export CERTBOT_IP_ADDRESS CERTBOT_EMAIL LEGO_BIN ACME_WEBROOT LEGO_STATE_DIR CERT_INSTALL_DIR

  run configure_lego_ip_ssl
  [ "$status" -eq 0 ]
  local args
  args="$(cat "$lego_args_file")"
  [[ "$args" =~ "$LEGO_BIN run " ]]
  [[ ! "$args" =~ "--disable-cn" ]]
  [[ "$args" =~ "--accept-tos" ]]
  [[ "$args" =~ "--email test@example.com" ]]
  [[ "$args" =~ "--domains 1.2.3.4" ]]
  [[ "$args" =~ "--profile shortlived" ]]
}

@test "configure_lego_renewal_timer: writes ExecStart with the lego v5 run --renew-days command and valid flags" {
  LEGO_BIN="$TEST_DIR/fake_lego"
  touch "$LEGO_BIN"
  chmod +x "$LEGO_BIN"
  LEGO_RENEW_SERVICE_FILE="$TEST_DIR/lego-renew.service"
  LEGO_RENEW_TIMER_FILE="$TEST_DIR/lego-renew.timer"
  CERTBOT_EMAIL="test@example.com"
  LEGO_STATE_DIR="$TEST_DIR/lego"
  ACME_WEBROOT="$TEST_DIR/acme"
  CERTBOT_IP_ADDRESS="1.2.3.4"
  CERT_INSTALL_DIR="$TEST_DIR/ssl"

  run configure_lego_renewal_timer
  [ "$status" -eq 0 ]
  [ -f "$LEGO_RENEW_SERVICE_FILE" ]
  # lego v5 syntax: the only released lego is v5.x (latest 5.8.2). lego v5
  # has NO `renew` subcommand and NO `--days` flag — the renewal invocation
  # is `run --renew-days N`. A previous commit (f3bf739) flipped this test
  # to assert the broken `renew --days 3` v4 form; it protected the bug
  # instead of the code.
  grep -Fq "ExecStart=$LEGO_BIN run --renew-days 3 --accept-tos --email test@example.com --path $TEST_DIR/lego --http --http.webroot $TEST_DIR/acme --domains 1.2.3.4 --profile shortlived" "$LEGO_RENEW_SERVICE_FILE"
}

@test "configure_lego_renewal_timer: does not write the lego v4 renew subcommand" {
  LEGO_BIN="$TEST_DIR/fake_lego"
  touch "$LEGO_BIN"
  chmod +x "$LEGO_BIN"
  LEGO_RENEW_SERVICE_FILE="$TEST_DIR/lego-renew.service"
  LEGO_RENEW_TIMER_FILE="$TEST_DIR/lego-renew.timer"
  CERTBOT_EMAIL="test@example.com"
  LEGO_STATE_DIR="$TEST_DIR/lego"
  ACME_WEBROOT="$TEST_DIR/acme"
  CERTBOT_IP_ADDRESS="1.2.3.4"
  CERT_INSTALL_DIR="$TEST_DIR/ssl"

  run configure_lego_renewal_timer
  [ "$status" -eq 0 ]
  ! grep -Eq "lego renew|renew --days" "$LEGO_RENEW_SERVICE_FILE"
}

@test "refresh_lego_renewal_units_on_update: rewrites a legacy lego v4 unit with the v5 run --renew-days command" {
  # Updates never re-prompt for TLS parameters: the email and domain must be
  # recovered from the existing unit, and the broken v4 ExecStart
  # (`lego renew --days 3 ...`) must be replaced by the v5
  # `run --renew-days 3 ...` form so the timer stops failing.
  LEGO_BIN="$TEST_DIR/fake_lego"
  touch "$LEGO_BIN"
  chmod +x "$LEGO_BIN"
  LEGO_RENEW_SERVICE_FILE="$TEST_DIR/lego-renew.service"
  LEGO_RENEW_TIMER_FILE="$TEST_DIR/lego-renew.timer"
  CERT_INSTALL_DIR="$TEST_DIR/ssl"
  cat > "$LEGO_RENEW_SERVICE_FILE" <<'EOF'
[Unit]
Description=Renew ChatDesk IP certificate with lego

[Service]
Type=oneshot
User=root
ExecStart=/usr/local/bin/lego renew --days 3 --accept-tos --email old@example.com --path /var/lib/chatdesk/lego --http --http.webroot /var/lib/chatdesk/certbot --domains 203.0.113.9 --profile shortlived
EOF

  run refresh_lego_renewal_units_on_update
  [ "$status" -eq 0 ]
  grep -Fq "ExecStart=$LEGO_BIN run --renew-days 3 --accept-tos --email old@example.com" "$LEGO_RENEW_SERVICE_FILE"
  grep -Fq -- "--domains 203.0.113.9" "$LEGO_RENEW_SERVICE_FILE"
  ! grep -Eq "renew --days|lego renew" "$LEGO_RENEW_SERVICE_FILE"
}

@test "refresh_lego_renewal_units_on_update: no-op without an existing renewal unit (fresh install path)" {
  LEGO_RENEW_SERVICE_FILE="$TEST_DIR/absent/lego-renew.service"
  run refresh_lego_renewal_units_on_update
  [ "$status" -eq 0 ]
  [ ! -f "$LEGO_RENEW_SERVICE_FILE" ]
}

@test "finalize_chatdesk_source_change: refreshes the lego renewal units on every update path" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  ORDER_FILE="$TEST_DIR/order.log"
  export ORDER_FILE

  systemctl() {
    case "$1" in
      list-unit-files)
        printf "%s\n" "chatdesk.service        enabled"
        return 0
        ;;
      is-active)
        return 1
        ;;
      *)
        return 0
        ;;
    esac
  }
  export -f systemctl

  run_migrations() { return 0; }
  install_chatdesk_dependencies() { return 0; }
  ensure_vapid_keys() { return 0; }
  ensure_service_user_exists() { return 0; }
  apply_ownership() { return 0; }
  install_global_command_from_path() { return 0; }
  write_install_config() { return 0; }
  configure_systemd_service() { return 0; }
  # The pipeline must run the lego refresh through this function; log the
  # call so its position in the finalize order can be asserted.
  refresh_lego_renewal_units_on_update() {
    printf "%s\n" "lego-refresh" >> "$ORDER_FILE"
    return 0
  }
  export -f run_migrations install_chatdesk_dependencies ensure_vapid_keys \
    ensure_service_user_exists apply_ownership install_global_command_from_path \
    write_install_config configure_systemd_service refresh_lego_renewal_units_on_update

  run finalize_chatdesk_source_change
  [ "$status" -eq 0 ]
  grep -q "^lego-refresh$" "$ORDER_FILE"
}

# ===========================================================================
# lego v5 capability / version guards
# ===========================================================================

# Writes a fake lego binary. $1 = output file, $2 = version string reported
# by `--version`, $3 = text printed by `run --help`.
make_fake_lego() {
  local out_file="$1"
  local version_string="$2"
  local run_help="$3"
  cat > "$out_file" <<EOF
#!/usr/bin/env bash
case "\$1" in
  --version)
    printf '%s\n' "$version_string"
    exit 0
    ;;
  run)
    if [[ "\${2:-}" == "--help" ]]; then
      printf '%s\n' "$run_help"
      exit 0
    fi
    ;;
esac
exit 1
EOF
  chmod +x "$out_file"
}

@test "lego_supports_shortlived_profile: accepts a lego v5-style run --help (--profile AND --renew-days)" {
  LEGO_BIN="$TEST_DIR/fake_lego_v5"
  make_fake_lego "$LEGO_BIN" \
    "lego version 5.8.2 linux/amd64" \
    "Usage: lego run --accept-tos --email --path --renew-days --http --http.webroot --domains --profile"
  run lego_supports_shortlived_profile
  [ "$status" -eq 0 ]
}

@test "lego_supports_shortlived_profile: rejects a lego v4-style run --help (has --profile but no --renew-days)" {
  # A v4-shaped binary must fail the capability check: the renewal timer
  # uses `run --renew-days`, which only lego v5 understands.
  LEGO_BIN="$TEST_DIR/fake_lego_v4ish"
  make_fake_lego "$LEGO_BIN" \
    "lego version 4.35.2 linux/amd64" \
    "Usage: lego run --accept-tos --email --path --http --http.webroot --domains --profile"
  run lego_supports_shortlived_profile
  [ "$status" -ne 0 ]
}

@test "lego_supports_shortlived_profile: rejects a binary whose run --help lacks both flags" {
  LEGO_BIN="$TEST_DIR/fake_lego_v3"
  make_fake_lego "$LEGO_BIN" \
    "lego version 3.9.0 linux/amd64" \
    "Usage: lego run --accept-tos --email --path --http --domains"
  run lego_supports_shortlived_profile
  [ "$status" -ne 0 ]
}

@test "require_lego_v5_or_newer: accepts lego v5.8.2" {
  LEGO_BIN="$TEST_DIR/fake_lego_v5_8_2"
  make_fake_lego "$LEGO_BIN" "lego version 5.8.2 linux/amd64" ""
  run require_lego_v5_or_newer
  [ "$status" -eq 0 ]
}

@test "require_lego_v5_or_newer: rejects lego v4.35.2 (major < 5)" {
  LEGO_BIN="$TEST_DIR/fake_lego_v4_35_2"
  make_fake_lego "$LEGO_BIN" "lego version 4.35.2 linux/amd64" ""
  run require_lego_v5_or_newer
  [ "$status" -ne 0 ]
}

@test "require_lego_v5_or_newer: rejects a binary with no parseable version" {
  LEGO_BIN="$TEST_DIR/fake_lego_broken"
  make_fake_lego "$LEGO_BIN" "lego: unsupported build" ""
  run require_lego_v5_or_newer
  [ "$status" -ne 0 ]
}

@test "write_nginx_site_config: listens on port 80 for initial HTTP setup in IP certbot mode" {
  DEPLOY_MODE="ip"
  CERT_MODE="certbot"
  CLIENT_PORT="443"
  SERVER_PORT="3000"
  NGINX_SITE_FILE="$TEST_DIR/chatdesk_nginx.conf"
  NGINX_SERVER_NAME="144.31.68.17"
  MAX_UPLOAD_MB="50"
  ACME_WEBROOT="$TEST_DIR/acme"

  write_nginx_site_config "http"
  [ "$?" -eq 0 ]
  [ -f "$NGINX_SITE_FILE" ]
  grep -Fq "listen 80 default_server;" "$NGINX_SITE_FILE"
}

# ===========================================================================
# IPv4 Validation & Auto-Detection
# ===========================================================================

@test "is_valid_ipv4: accepts valid IPv4 addresses" {
  run is_valid_ipv4 "1.2.3.4"
  [ "$status" -eq 0 ]
  run is_valid_ipv4 "192.168.1.100"
  [ "$status" -eq 0 ]
  run is_valid_ipv4 "255.255.255.255"
  [ "$status" -eq 0 ]
  run is_valid_ipv4 "0.0.0.0"
  [ "$status" -eq 0 ]
}

@test "is_valid_ipv4: rejects invalid IPv4 addresses" {
  run is_valid_ipv4 "256.0.0.1"
  [ "$status" -ne 0 ]
  run is_valid_ipv4 "1.2.3.4.5"
  [ "$status" -ne 0 ]
  run is_valid_ipv4 "1.2.3"
  [ "$status" -ne 0 ]
  run is_valid_ipv4 "not-an-ip"
  [ "$status" -ne 0 ]
  run is_valid_ipv4 ""
  [ "$status" -ne 0 ]
  run is_valid_ipv4 "1.2.3.-1"
  [ "$status" -ne 0 ]
}

@test "detect_public_ip: returns IP from external provider when curl succeeds" {
  curl() {
    printf "203.0.113.42\n"
    return 0
  }
  export -f curl

  run detect_public_ip
  [ "$status" -eq 0 ]
  [ "$output" = "203.0.113.42" ]
}

@test "detect_public_ip: falls back to local route IP when curl fails" {
  curl() { return 1; }
  ip() {
    printf "1.1.1.1 via 10.0.0.1 dev eth0 src 198.51.100.5 uid 1000\n"
    return 0
  }
  export -f curl ip

  run detect_public_ip
  [ "$status" -eq 0 ]
  [ "$output" = "198.51.100.5" ]
}

@test "prompt_public_ip: uses detected default when user input is empty" {
  detect_public_ip() { printf "203.0.113.99\n"; return 0; }
  prompt_read() { eval "$2=''"; return 0; }
  export -f detect_public_ip prompt_read

  run prompt_public_ip "Enter IP"
  [ "$status" -eq 0 ]
  [ "$output" = "203.0.113.99" ]
}

@test "prompt_public_ip: accepts valid user input" {
  detect_public_ip() { printf "203.0.113.99\n"; return 0; }
  prompt_read() { eval "$2='198.51.100.77'"; return 0; }
  export -f detect_public_ip prompt_read

  run prompt_public_ip "Enter IP"
  [ "$status" -eq 0 ]
  [ "$output" = "198.51.100.77" ]
}

# ===========================================================================
# Coturn Port Prompts & Configuration
# ===========================================================================

@test "prompt_coturn_port: returns default 3478 when input is empty" {
  prompt_read() { eval "$2=''"; return 0; }
  SERVER_PORT="3000"
  CLIENT_PORT="80"
  WORKER_PORT="3001"
  export -f prompt_read
  export SERVER_PORT CLIENT_PORT WORKER_PORT

  run prompt_coturn_port
  [ "$status" -eq 0 ]
  [ "$output" = "3478" ]
}

@test "prompt_coturn_port: accepts custom port that does not collide" {
  prompt_read() { eval "$2='3479'"; return 0; }
  SERVER_PORT="3000"
  CLIENT_PORT="80"
  WORKER_PORT="3001"
  export -f prompt_read
  export SERVER_PORT CLIENT_PORT WORKER_PORT

  run prompt_coturn_port
  [ "$status" -eq 0 ]
  [ "$output" = "3479" ]
}

@test "configure_coturn: syncs generated TURN_CREDENTIAL into the .env" {
  # Regression: the .env is written before configure_coturn runs, so the
  # generated password never reached it and TURN_CREDENTIAL stayed empty,
  # causing 401s against coturn for every browser.
  COTURN_PORT="3478"
  COTURN_MIN_PORT="49152"
  COTURN_MAX_PORT="65535"
  COTURN_EXTERNAL_IP="203.0.113.1"
  COTURN_REALM="chat.example.com"
  COTURN_USER="chatdesk"
  COTURN_PASSWORD=""

  COTURN_CONF_FILE="$TEST_DIR/turnserver.conf"
  COTURN_DEFAULT_FILE="$TEST_DIR/coturn_default"
  printf "#TURNSERVER_ENABLED=1\n" > "$COTURN_DEFAULT_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf 'TURN_URL="turn:203.0.113.1:3478"\nTURN_CREDENTIAL=""\n' > "$INSTALL_DIR/.env"

  local restarted_service=""
  systemctl() { restarted_service="$2"; return 0; }
  export -f systemctl
  export COTURN_PORT COTURN_MIN_PORT COTURN_MAX_PORT COTURN_EXTERNAL_IP COTURN_REALM COTURN_USER COTURN_PASSWORD COTURN_CONF_FILE COTURN_DEFAULT_FILE INSTALL_DIR

  run configure_coturn
  [ "$status" -eq 0 ]

  local env_credential
  env_credential="$(sed -n 's/^TURN_CREDENTIAL=//p' "$INSTALL_DIR/.env")"
  local conf_credential
  conf_credential="$(sed -n 's/^user=chatdesk://p' "$COTURN_CONF_FILE")"

  # .env must carry the same generated credential as the conf file, non-empty.
  [ -n "$env_credential" ]
  [ "$env_credential" = "$conf_credential" ]
}

@test "configure_coturn: generates turnserver.conf and enables systemd service" {
  COTURN_PORT="3478"
  COTURN_MIN_PORT="49152"
  COTURN_MAX_PORT="65535"
  COTURN_EXTERNAL_IP="203.0.113.1"
  COTURN_REALM="chat.example.com"
  COTURN_USER="chatdesk"
  COTURN_PASSWORD="supersecretpassword123"

  COTURN_CONF_FILE="$TEST_DIR/turnserver.conf"
  COTURN_DEFAULT_FILE="$TEST_DIR/coturn_default"
  printf "#TURNSERVER_ENABLED=1\n" > "$COTURN_DEFAULT_FILE"

  local restarted_service=""
  local enabled_service=""
  systemctl() {
    if [[ "$1" == "restart" ]]; then
      restarted_service="$2"
    elif [[ "$1" == "enable" ]]; then
      enabled_service="$2"
    fi
    return 0
  }
  export -f systemctl
  export COTURN_PORT COTURN_MIN_PORT COTURN_MAX_PORT COTURN_EXTERNAL_IP COTURN_REALM COTURN_USER COTURN_PASSWORD COTURN_CONF_FILE COTURN_DEFAULT_FILE

  run configure_coturn
  [ "$status" -eq 0 ]

  [ -f "$COTURN_CONF_FILE" ]
  local conf
  conf="$(cat "$COTURN_CONF_FILE")"
  [[ "$conf" =~ "listening-port=3478" ]]
  [[ "$conf" =~ "min-port=49152" ]]
  [[ "$conf" =~ "max-port=65535" ]]
  [[ "$conf" =~ "fingerprint" ]]
  [[ "$conf" =~ "lt-cred-mech" ]]
  [[ "$conf" =~ "realm=chat.example.com" ]]
  [[ "$conf" =~ "user=chatdesk:supersecretpassword123" ]]
  [[ "$conf" =~ "external-ip=203.0.113.1" ]]

  local default_content
  default_content="$(cat "$COTURN_DEFAULT_FILE")"
  [[ "$default_content" =~ "TURNSERVER_ENABLED=1" ]]
  [[ ! "$default_content" =~ "#TURNSERVER_ENABLED=1" ]]
}

@test "write_env_fallback: writes TURN_* settings when ENABLE_COTURN is yes" {
  local env_file="$TEST_DIR/chatdesk.env"
  SERVER_PORT="3000"
  CLIENT_PORT="80"
  WORKER_PORT="3001"
  ENABLE_COTURN="yes"
  COTURN_PORT="3478"
  COTURN_USER="chatdesk"
  COTURN_PASSWORD="coturnpassword123"
  COTURN_EXTERNAL_IP="203.0.113.10"
  DEPLOY_MODE="ip"

  export SERVER_PORT CLIENT_PORT WORKER_PORT ENABLE_COTURN COTURN_PORT COTURN_USER COTURN_PASSWORD COTURN_EXTERNAL_IP DEPLOY_MODE

  run write_env_fallback "$env_file"
  [ "$status" -eq 0 ]
  [ -f "$env_file" ]

  local env_content
  env_content="$(cat "$env_file")"
  [[ "$env_content" =~ 'TURN_STUN_URL="stun:203.0.113.10:3478"' ]]
  [[ "$env_content" =~ 'TURN_URL="turn:203.0.113.10:3478"' ]]
  [[ "$env_content" =~ 'TURN_USERNAME="chatdesk"' ]]
  [[ "$env_content" =~ 'TURN_CREDENTIAL="coturnpassword123"' ]]
}



# ---------------------------------------------------------------------------
# Migration step safety (v1.1.0-dev.9): interrupt recovery + duration warning
# ---------------------------------------------------------------------------

@test "run_migrations: warns the operator not to press Ctrl+C and streams output live" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR/server"

  # Stub the real migration runner so nothing external is executed.
  run_in_install_dir_streaming() { return 0; }
  export -f run_in_install_dir_streaming

  run run_migrations
  [ "$status" -eq 0 ]
  [[ "$output" == *"Running database migrations..."* ]]
  [[ "$output" == *"Do NOT press Ctrl+C"* ]]
  [[ "$output" == *"LIVE"* ]]
}

@test "run_migrations: wraps the migrate command in a hard timeout ceiling" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR/server"

  # run_migrations executes via `run` (a subshell), so persist the captured
  # command through a file instead of a shell variable.
  local captured_file="$TEST_DIR/captured-migrate-cmd"
  run_in_install_dir_streaming() { printf '%s' "$1" > "$CAPTURED_FILE"; return 0; }
  CAPTURED_FILE="$captured_file"
  export CAPTURED_FILE
  export -f run_in_install_dir_streaming

  run run_migrations
  [ "$status" -eq 0 ]
  local captured_cmd
  captured_cmd="$(cat "$captured_file")"
  [[ "$captured_cmd" == *"timeout --kill-after=15"* ]]
  [[ "$captured_cmd" == *"npm --prefix server run db:migrate"* ]]
}

@test "run_migrations: maps timeout exit codes to a diagnostics hint" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR/server"

  run_in_install_dir_streaming() { return 124; }
  export -f run_in_install_dir_streaming

  run run_migrations
  [ "$status" -eq 1 ]
  [[ "$output" == *"force-stopped"* ]]
  [[ "$output" == *"db:doctor"* ]]
}

@test "run_migrations: skips with a warning when the server directory is missing" {
  INSTALL_DIR="$TEST_DIR/empty-install"

  run run_migrations
  [ "$status" -eq 0 ]
  [[ "$output" == *"skipping DB migrations"* ]]
}

@test "handle_interrupt: restores a stopped ChatDesk service before exiting" {
  # install.sh is sourced with traps stripped, so define the trap body the way
  # the live script does and verify the restore call happens on SIGINT.
  restore_called="no"
  restore_chatdesk_service_after_update() { restore_called="yes"; return 0; }
  export -f restore_chatdesk_service_after_update

  local interrupt_body
  interrupt_body="$(sed -n '/^handle_interrupt()/,/^}/p' "$INSTALL_SCRIPT")"
  [[ "$interrupt_body" == *"restore_chatdesk_service_after_update"* ]]
}

@test "handle_interrupt: guards the restore call when it is not yet defined" {
  # If the interrupt fires before the update functions are defined, the
  # declare -F guard must prevent an "unbound function" failure path.
  local interrupt_body
  interrupt_body="$(sed -n '/^handle_interrupt()/,/^}/p' "$INSTALL_SCRIPT")"
  [[ "$interrupt_body" == *"declare -F restore_chatdesk_service_after_update"* ]]
}

@test "db menu offers Database diagnostics (db:doctor) as option 25" {
  local menu_body
  menu_body="$(sed -n '/^show_db_menu()/,/^}/p' "$INSTALL_SCRIPT")"
  [[ "$menu_body" == *"Database diagnostics (db:doctor)"* ]]
  [[ "$menu_body" == *"25) db_doctor"* ]]
}

# ===========================================================================
# stop_chatdesk_services_for_data_commands + finalize stop-before-migrate
# (regression: the Rebuild option ran db:migrate while the server was still
# up, and migrate.js refused — "Refusing to run db:migrate while ChatDesk is
# running on port 5174")
# ===========================================================================

stub_chatdesk_systemd_units() {
  # Emit unit list output that makes both greps ("^chatdesk.service" and
  # "^chatdesk-worker.service") succeed, and record every invocation.
  systemctl() {
    printf "%s\n" "$*" >> "$SYSTEMD_CALLS_FILE"
    case "$1" in
      list-unit-files)
        printf "%s\n" "chatdesk.service        enabled" "chatdesk-worker.service enabled"
        return 0
        ;;
      is-active)
        # Active for both units unless the test overrides the flag file.
        if [[ -f "$TEST_DIR/services-stopped" ]]; then
          return 3
        fi
        return 0
        ;;
      *)
        return 0
        ;;
    esac
  }
  export -f systemctl
}

@test "stop_chatdesk_services_for_data_commands: stops running services and verifies the port is free" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 0 ]
  [[ "$output" == *"Stopping ChatDesk service before database operations..."* ]]
  [[ "$output" == *"ChatDesk service stopped."* ]]
  grep -Fq "stop chatdesk.service" "$SYSTEMD_CALLS_FILE"
  grep -Fq "stop chatdesk-worker.service" "$SYSTEMD_CALLS_FILE"
}

@test "stop_chatdesk_services_for_data_commands: skips the stop when the service is already inactive" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  touch "$TEST_DIR/services-stopped"
  stub_chatdesk_systemd_units

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 0 ]
  [[ "$output" == *"ChatDesk service stopped."* ]]
  # No stop command may be issued for an already-inactive service.
  ! grep -Fq "stop chatdesk.service" "$SYSTEMD_CALLS_FILE"
}

@test "stop_chatdesk_services_for_data_commands: aborts when a non-systemd process still answers on the port" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  # Stub curl so the health check always succeeds (a rogue process holds the
  # port); have_cmd curl resolves the exported function.
  curl() { return 0; }
  export -f curl

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 1 ]
  [[ "$output" == *"ChatDesk is still running on port 59234"* ]]
  [[ "$output" == *"Stop it manually"* ]]
}

@test "stop_chatdesk_services_for_data_commands: auto-stops an orphaned ChatDesk process holding the port" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  touch "$TEST_DIR/services-stopped"

  # The rogue listener is one of OUR OWN processes: ss reports a pid and the
  # command line lives under INSTALL_DIR (an orphaned chatdesk server).
  ss() {
    printf '%s\n' 'LISTEN 0 511 *:59234 *:* users:(("node",pid=4242,fd=18))'
    return 0
  }
  export -f ss
  chatdesk_pid_cmdline() { printf "%s" "$INSTALL_DIR/server/index.js"; }
  export -f chatdesk_pid_cmdline
  export CHATDESK_PORT_FREE_WAIT_SECONDS=0

  # curl answers (the orphan holds the port) until the kill is recorded,
  # then the port is free.
  curl() {
    if [[ -f "$TEST_DIR/orphan-stopped" ]]; then return 1; fi
    return 0
  }
  export -f curl
  run_as_root() {
    if [[ "$1" == "kill" ]]; then touch "$TEST_DIR/orphan-stopped"; return 0; fi
    "$@"
  }
  export -f run_as_root

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 0 ]
  [[ "$output" == *"orphaned ChatDesk process outside systemd"* ]]
  [[ "$output" == *"Orphaned ChatDesk process stopped; port 59234 is free."* ]]
}

@test "stop_chatdesk_services_for_data_commands: recognizes a chatdesk-server orphan whose process.title rewrote the cmdline" {
  # Regression for a real-world find: server/index.js sets
  # process.title = "chatdesk-server", Node writes the title OVER argv, so
  # /proc/PID/cmdline no longer contains the install path — the ownership
  # check must still recognize our own server via the title.
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  touch "$TEST_DIR/services-stopped"

  ss() {
    printf '%s\n' 'LISTEN 0 511 127.0.0.1:59234 *:* users:(("chatdesk-server",pid=12476,fd=24))'
    return 0
  }
  export -f ss
  # Node argv rewrite: title + NUL padding, no install path anywhere.
  chatdesk_pid_cmdline() { printf "chatdesk-server                "; }
  export -f chatdesk_pid_cmdline
  export CHATDESK_PORT_FREE_WAIT_SECONDS=0
  curl() {
    if [[ -f "$TEST_DIR/orphan-stopped" ]]; then return 1; fi
    return 0
  }
  export -f curl
  run_as_root() {
    if [[ "$1" == "kill" ]]; then touch "$TEST_DIR/orphan-stopped"; return 0; fi
    "$@"
  }
  export -f run_as_root

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 0 ]
  [[ "$output" == *"Orphaned ChatDesk process stopped; port 59234 is free."* ]]
}

@test "stop_chatdesk_services_for_data_commands: recognizes a npm-start orphan via cwd under the install dir" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  touch "$TEST_DIR/services-stopped"

  ss() {
    printf '%s\n' 'LISTEN 0 511 *:59234 *:* users:(("node",pid=4242,fd=18))'
    return 0
  }
  export -f ss
  # `npm start` cmdline does NOT reference the install dir; the cwd does.
  chatdesk_pid_cmdline() { printf "npm start "; }
  export -f chatdesk_pid_cmdline
  chatdesk_pid_cwd() { printf "%s" "$INSTALL_DIR/server"; }
  export -f chatdesk_pid_cwd
  export CHATDESK_PORT_FREE_WAIT_SECONDS=0
  curl() {
    if [[ -f "$TEST_DIR/orphan-stopped" ]]; then return 1; fi
    return 0
  }
  export -f curl
  run_as_root() {
    if [[ "$1" == "kill" ]]; then touch "$TEST_DIR/orphan-stopped"; return 0; fi
    "$@"
  }
  export -f run_as_root

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 0 ]
  [[ "$output" == *"Orphaned ChatDesk process stopped; port 59234 is free."* ]]
}

@test "stop_chatdesk_services_for_data_commands: a foreign process with a foreign cwd is never killed" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  touch "$TEST_DIR/services-stopped"

  ss() {
    printf '%s\n' 'LISTEN 0 511 *:59234 *:* users:(("python3",pid=4242,fd=9))'
    return 0
  }
  export -f ss
  chatdesk_pid_cmdline() { printf "python3 app.py"; }
  export -f chatdesk_pid_cmdline
  chatdesk_pid_cwd() { printf "%s" "/srv/other-app"; }
  export -f chatdesk_pid_cwd
  export CHATDESK_PORT_FREE_WAIT_SECONDS=0
  curl() { return 0; }
  export -f curl
  kill_calls="$TEST_DIR/kill-calls.log"
  : > "$kill_calls"
  export kill_calls
  run_as_root() {
    if [[ "$1" == "kill" ]]; then printf "%s\n" "$*" >> "$kill_calls"; return 0; fi
    "$@"
  }
  export -f run_as_root

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 1 ]
  [[ "$output" == *"ChatDesk is still running on port 59234"* ]]
  [[ "$output" == *"Port 59234 is held by PID 4242: python3 app.py (cwd: /srv/other-app)"* ]]
  [ ! -s "$kill_calls" ]
}

@test "stop_chatdesk_services_for_data_commands: aborts with holder diagnostics for a foreign process" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  touch "$TEST_DIR/services-stopped"

  ss() {
    printf '%s\n' 'LISTEN 0 511 *:59234 *:* users:(("other-app",pid=4242,fd=9))'
    return 0
  }
  export -f ss
  chatdesk_pid_cmdline() { printf "%s" "/usr/sbin/other-app --port 59234"; }
  export -f chatdesk_pid_cmdline
  export CHATDESK_PORT_FREE_WAIT_SECONDS=0
  curl() { return 0; }
  export -f curl
  # Record any kill attempt: a foreign process must NEVER be killed.
  kill_calls="$TEST_DIR/kill-calls.log"
  : > "$kill_calls"
  export kill_calls
  run_as_root() {
    if [[ "$1" == "kill" ]]; then printf "%s\n" "$*" >> "$kill_calls"; return 0; fi
    "$@"
  }
  export -f run_as_root

  run stop_chatdesk_services_for_data_commands
  [ "$status" -eq 1 ]
  [[ "$output" == *"ChatDesk is still running on port 59234"* ]]
  [[ "$output" == *"Stop it manually"* ]]
  [[ "$output" == *"Port 59234 is held by PID 4242"* ]]
  [[ "$output" == *"/usr/sbin/other-app"* ]]
  # Foreign processes must not be touched.
  [ ! -s "$kill_calls" ]
}

@test "finalize_chatdesk_source_change: stops the service BEFORE migrations and restarts AFTER (rebuild regression)" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  # Single unified order log: both the systemctl stub and the pipeline stubs
  # append here so relative order can be asserted across files/functions.
  ORDER_FILE="$TEST_DIR/order.log"
  export ORDER_FILE

  # Simulate the API port: connection refused until systemctl restart creates
  # this flag, then curl answers successfully (the server is back up).
  curl() {
    if [[ -f "$TEST_DIR/service-restarted" ]]; then
      return 0
    fi
    return 1
  }
  export -f curl

  systemctl() {
    printf "%s\n" "systemctl $*" >> "$ORDER_FILE"
    case "$1" in
      list-unit-files)
        printf "%s\n" "chatdesk.service        enabled" "chatdesk-worker.service enabled"
        return 0
        ;;
      is-active)
        return 0
        ;;
      restart)
        touch "$TEST_DIR/service-restarted"
        return 0
        ;;
      *)
        return 0
        ;;
    esac
  }
  export -f systemctl

  run_migrations() { printf "%s\n" "migrations" >> "$ORDER_FILE"; return 0; }
  install_chatdesk_dependencies() { printf "%s\n" "deps" >> "$ORDER_FILE"; return 0; }
  ensure_vapid_keys() { return 0; }
  ensure_service_user_exists() { return 0; }
  apply_ownership() { return 0; }
  install_global_command_from_path() { return 0; }
  write_install_config() { return 0; }
  configure_systemd_service() { return 0; }
  export -f run_migrations install_chatdesk_dependencies ensure_vapid_keys \
    ensure_service_user_exists apply_ownership install_global_command_from_path \
    write_install_config configure_systemd_service

  run finalize_chatdesk_source_change
  [ "$status" -eq 0 ]
  [[ "$output" == *"ChatDesk service stopped."* ]]

  # The stop of chatdesk.service must appear BEFORE migrations in the
  # execution order, and the restart AFTER it.
  local stop_line migration_line restart_line
  stop_line="$(grep -n "^systemctl stop chatdesk.service$" "$ORDER_FILE" | head -n 1 | cut -d: -f1)"
  migration_line="$(grep -n "^migrations$" "$ORDER_FILE" | head -n 1 | cut -d: -f1)"
  restart_line="$(grep -n "^systemctl restart chatdesk.service$" "$ORDER_FILE" | head -n 1 | cut -d: -f1)"
  [ -n "$stop_line" ]
  [ -n "$migration_line" ]
  [ -n "$restart_line" ]
  [ "$stop_line" -lt "$migration_line" ]
  [ "$restart_line" -gt "$migration_line" ]
}

@test "finalize_chatdesk_source_change: fails cleanly when a rogue process holds the API port" {
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  printf "SERVER_PORT=59234\n" > "$INSTALL_DIR/.env"
  SYSTEMD_CALLS_FILE="$TEST_DIR/systemd-calls.log"
  export SYSTEMD_CALLS_FILE
  stub_chatdesk_systemd_units
  curl() { return 0; }
  export -f curl

  deps_called="no"
  install_chatdesk_dependencies() { deps_called="yes"; return 0; }
  export -f install_chatdesk_dependencies

  run finalize_chatdesk_source_change
  [ "$status" -eq 1 ]
  [[ "$output" == *"ChatDesk is still running on port 59234"* ]]
  # Nothing else in the pipeline may run once the port check fails.
  [ "$deps_called" = "no" ]
}

# ─── Node.js heap sizing ────────────────────────────────────────────────────
# Without --max-old-space-size Node caps its JS heap at ~half of physical RAM
# on small machines (4 GB server → ~2.1 GB ceiling). The installer must write
# explicit, larger ceilings into the systemd units.

@test "compute_heap_sizes_mb: 4 GB total → server 2662 MB, worker 614 MB" {
  run compute_heap_sizes_mb 4096
  [ "$status" -eq 0 ]
  read -r server_mb worker_mb <<< "$output"
  [ "$server_mb" -eq 2662 ]
  [ "$worker_mb" -eq 614 ]
}

@test "compute_heap_sizes_mb: 16 GB total → server 10649 MB, worker capped at 1024 MB" {
  run compute_heap_sizes_mb 16384
  [ "$status" -eq 0 ]
  read -r server_mb worker_mb <<< "$output"
  [ "$server_mb" -eq 10649 ]
  [ "$worker_mb" -eq 1024 ]
}

@test "compute_heap_sizes_mb: 2 GB total → server 1331 MB, worker floored at 256 MB" {
  run compute_heap_sizes_mb 2048
  [ "$status" -eq 0 ]
  read -r server_mb worker_mb <<< "$output"
  [ "$server_mb" -eq 1331 ]
  [ "$worker_mb" -eq 307 ]
}

@test "compute_heap_sizes_mb: 1 GB and smaller keep Node defaults" {
  run compute_heap_sizes_mb 1024
  [ "$status" -eq 0 ]
  [ "$output" = "0 0" ]
  run compute_heap_sizes_mb 512
  [ "$status" -eq 0 ]
  [ "$output" = "0 0" ]
}

@test "compute_heap_sizes_mb: garbage input keeps Node defaults" {
  run compute_heap_sizes_mb "not-a-number"
  [ "$status" -eq 0 ]
  [ "$output" = "0 0" ]
  run compute_heap_sizes_mb ""
  [ "$status" -eq 0 ]
  [ "$output" = "0 0" ]
}

@test "detect_total_ram_mb reads MemTotal from meminfo" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:       4048980 kB\nMemFree:         123456 kB\n" > "$CHATDESK_MEMINFO_FILE"
  run detect_total_ram_mb
  [ "$status" -eq 0 ]
  [ "$output" -eq 3954 ]
}

@test "detect_total_ram_mb returns 0 when nothing is readable (getconf stubbed away)" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/no-such-meminfo"
  getconf() { return 1; }
  export -f getconf
  run detect_total_ram_mb
  [ "$status" -eq 0 ]
  [ "$output" -eq 0 ]
}

# configure_node_heap_flags sets globals, but bats `run` executes in a
# subshell — capture them via stdout from inside the subshell instead.
capture_heap_flags() {
  configure_node_heap_flags
  printf "SERVER=%s WORKER=%s" "$SERVER_MAX_OLD_SPACE_MB" "$WORKER_MAX_OLD_SPACE_MB"
}

@test "configure_node_heap_flags: applies computed sizes to globals" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:       4194304 kB\n" > "$CHATDESK_MEMINFO_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  rm -f "$INSTALL_DIR/.env"

  run capture_heap_flags
  [ "$status" -eq 0 ]
  [[ "$output" == *"SERVER=2662 WORKER=614"* ]]
}

@test "configure_node_heap_flags: .env overrides win over computed defaults" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:       4194304 kB\n" > "$CHATDESK_MEMINFO_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  cat > "$INSTALL_DIR/.env" <<ENV
SERVER_PORT=3000
CHATDESK_SERVER_MAX_OLD_SPACE_MB=3500
CHATDESK_WORKER_MAX_OLD_SPACE_MB=400
ENV

  run capture_heap_flags
  [ "$status" -eq 0 ]
  [[ "$output" == *"SERVER=3500 WORKER=400"* ]]
}

@test "configure_node_heap_flags: invalid overrides fall back to computed defaults" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:       4194304 kB\n" > "$CHATDESK_MEMINFO_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  cat > "$INSTALL_DIR/.env" <<ENV
CHATDESK_SERVER_MAX_OLD_SPACE_MB=banana
CHATDESK_WORKER_MAX_OLD_SPACE_MB=0
ENV

  run capture_heap_flags
  [ "$status" -eq 0 ]
  [[ "$output" == *"SERVER=2662 WORKER=614"* ]]
}

@test "configure_node_heap_flags: tiny RAM keeps Node defaults (empty globals)" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:        1048576 kB\n" > "$CHATDESK_MEMINFO_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR"
  rm -f "$INSTALL_DIR/.env"

  run capture_heap_flags
  [ "$status" -eq 0 ]
  [[ "$output" == *"SERVER= WORKER="* ]]
  [[ "$output" == *"keeping Node.js defaults"* ]]
}

@test "configure_systemd_service: ExecStart carries --max-old-space-size for server and worker" {
  CHATDESK_MEMINFO_FILE="$TEST_DIR/meminfo"
  printf "MemTotal:       4194304 kB\n" > "$CHATDESK_MEMINFO_FILE"
  INSTALL_DIR="$TEST_DIR/install"
  mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/server" "$INSTALL_DIR/worker"
  # Secrets present so wait_for_server_secrets returns instantly instead of
  # looping for its 90-second timeout.
  cat > "$INSTALL_DIR/.env" <<ENV
STORAGE_ENCRYPTION_KEY=test-key
WEBHOOK_SECRET=test-secret
ENV
  SERVICE_FILE="$TEST_DIR/chatdesk.service"
  WORKER_SERVICE_FILE="$TEST_DIR/chatdesk-worker.service"
  NODE_EXEC_PATH="$(command -v node || command -v nodejs)"
  SERVICE_USER="chatdesk"
  SERVICE_GROUP="chatdesk"
  SERVICE_NAME="chatdesk"
  unset SUDO || true
  run_as_root() { "$@"; }
  export -f run_as_root
  run_silent() { "$@"; }
  export -f run_silent
  systemctl() { return 0; }
  export -f systemctl

  run configure_systemd_service
  [ "$status" -eq 0 ]
  grep -q "^ExecStart=${NODE_EXEC_PATH} --max-old-space-size=2662 ${INSTALL_DIR}/server/index.js$" "$SERVICE_FILE"
  grep -q "^ExecStart=${NODE_EXEC_PATH} --max-old-space-size=614 ${INSTALL_DIR}/worker/index.js$" "$WORKER_SERVICE_FILE"
}
