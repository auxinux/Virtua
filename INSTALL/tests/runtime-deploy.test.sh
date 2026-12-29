#!/usr/bin/env bash
# Tests of INSTALL/runtime-deploy.sh against temporary directories, with stub
# systemctl/curl/journalctl in PATH. Touches nothing on the host; no root needed.
#   bash INSTALL/tests/runtime-deploy.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="${HERE}/../runtime-deploy.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
FAILED=0 PASSED=0

check() { # description command...
    local what="$1"; shift
    if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi
}
has() { [[ "$(cat "$1" 2>/dev/null)" == "$2" ]]; }
absent() { [[ ! -e "$1" ]]; }
log_has() { grep -q -- "$1" "$T/log"; }

mkdir -p "$ROOT/bin"
cat > "$ROOT/bin/systemctl" <<'STUB'
#!/bin/bash
echo "systemctl $*" >> "$T/log"
[[ "$1" == --quiet ]] && shift
running="$(cat "$T/opt/app/apps/api/dist/server.js" 2>/dev/null)"
case "$1" in
    cat) [[ -f "$T/units" ]] ;;
    stop) rm -f "$T/up" ;;
    restart) [[ -n "$running" ]] && touch "$T/up"; touch "$T/up" ;;
    is-active) [[ -f "$T/up" ]] ;;
    show) [[ -f "$T/up" && "$running" == broken ]] && echo 5 || echo 0 ;;
    *) : ;;
esac
STUB
cat > "$ROOT/bin/curl" <<'STUB'
#!/bin/bash
[[ -f "$T/up" && ! -f "$T/mute" && "$(cat "$T/opt/app/apps/api/dist/server.js" 2>/dev/null)" != broken ]]
STUB
printf '#!/bin/bash\nexit 0\n' > "$ROOT/bin/journalctl"
printf '#!/bin/bash\nexit 0\n' > "$ROOT/bin/sleep"
chmod +x "$ROOT"/bin/*

# A host running version "old", with version "$1" staged.
setup() {
    T="$(mktemp -d "$ROOT/case.XXXX")"; export T
    mkdir -p "$T/opt/app/apps/api/dist" "$T/opt/app/apps/ui/dist" "$T/opt/app/node_modules/dep" \
             "$T/opt/app/packages/shared/dist" "$T/data/db"
    echo old > "$T/opt/app/apps/api/dist/server.js"
    echo old > "$T/opt/app/node_modules/dep/v"
    echo old > "$T/opt/app/packages/shared/dist/v"
    echo old > "$T/opt/app/apps/ui/dist/v"
    echo "AUXINUX_SESSION_SECRET=x" > "$T/opt/app/apps/api/.env"
    echo main > "$T/data/db/auxinux.sqlite"; echo wal > "$T/data/db/auxinux.sqlite-wal"
    echo "2026 version=0.8.19" > "$T/data/.install-completed"
    touch "$T/units" "$T/up" "$T/log"
    python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$T/sock"
    if [[ -n "${1:-}" ]]; then
        local s="$T/opt/app.staging"
        mkdir -p "$s/apps/api/dist" "$s/apps/ui/dist" "$s/apps/api/node_modules/extra" "$s/node_modules/dep" "$s/packages/shared/dist"
        echo "$1" > "$s/apps/api/dist/server.js"
        echo "$1" > "$s/node_modules/dep/v"; echo "$1" > "$s/packages/shared/dist/v"; echo "$1" > "$s/apps/ui/dist/v"
    fi
}

# Runs $1 in a shell that looks like install.sh after its setup.
run() {
    PATH="$ROOT/bin:$PATH" bash -c '
        set -euo pipefail
        INSTALL_DIR="$T/opt/app"; AUXINUX_DATA_DIR="$T/data"; AUXINUX_PORT=8441
        AUXINUX_RUNNER_SOCK="$T/sock"; PROJECT_VERSION=new; RUNTIME_LOCK_FILE="$T/lock"
        info() { echo "I $*"; }; warn() { echo "W $*"; }; success() { echo "S $*"; }; step() { echo "== $*"; }
        write_progress() { echo "progress $*"; }
        error() { echo "E $*"; exit 1; }
        read_env_value() { [[ -f "$1" ]] || return 0; grep -E "^$2=" "$1" | tail -1 | cut -d= -f2- || true; }
        install_cli_binary() { :; }
        source "$0"
        trap runtime_exit_guard EXIT
        trap "exit 143" TERM
        acquire_install_lock
        '"$1" "$LIB" > "$T/out" 2>&1
}

echo "switch to a working version"
setup new; run deploy_runtime; rc=$?
check "exit 0" test "$rc" = 0
check "new API in place" has "$T/opt/app/apps/api/dist/server.js" new
check "new dependencies in place" has "$T/opt/app/node_modules/dep/v" new
check "nested node_modules moved" test -d "$T/opt/app/apps/api/node_modules/extra"
check ".env untouched" has "$T/opt/app/apps/api/.env" "AUXINUX_SESSION_SECRET=x"
check "previous and staging removed" absent "$T/opt/app.previous"
check "staging removed" absent "$T/opt/app.staging"
b="$(echo "$T"/data/db/backups/*-0.8.19)"
check "database copied before the switch" has "$b/auxinux.sqlite" main
check "WAL copied with it" has "$b/auxinux.sqlite-wal" wal
check "backup directory is private" test "$(stat -c %a "$b")" = 700
check "backup file is private" test "$(stat -c %a "$b/auxinux.sqlite")" = 600

echo "version that crashes at start"
setup broken; run deploy_runtime; rc=$?
check "exit 3" test "$rc" = 3
check "old API restored" has "$T/opt/app/apps/api/dist/server.js" old
check "old dependencies restored" has "$T/opt/app/node_modules/dep/v" old
check "old UI restored" has "$T/opt/app/apps/ui/dist/v" old
check "services up" test -f "$T/up"
check "no leftover" absent "$T/opt/app.previous"

echo "panel silent after the update, answering before"
setup new; PATH="$ROOT/bin:$PATH"; run 'touch "$T/mute.later"; eval "$(declare -f swap_runtime_in | sed "1s/swap_runtime_in/real_swap/")"; swap_runtime_in() { touch "$T/mute"; real_swap; }; deploy_runtime'; rc=$?
check "exit 3" test "$rc" = 3
check "old API restored" has "$T/opt/app/apps/api/dist/server.js" old

echo "panel already silent before the update"
setup new; touch "$T/mute"; run deploy_runtime; rc=$?
check "kept" has "$T/opt/app/apps/api/dist/server.js" new
check "exit 0" test "$rc" = 0

echo "failed first installation"
setup broken; rm -rf "$T/opt/app/apps/api/dist" "$T/opt/app/node_modules"; run deploy_runtime; rc=$?
check "exit 3, not reported as success" test "$rc" = 3

echo "database cannot be copied"
setup new; rm -rf "$T/data/db/backups"; echo file > "$T/data/db/backups"; run deploy_runtime; rc=$?
check "exit 1" test "$rc" = 1
check "old version kept" has "$T/opt/app/apps/api/dist/server.js" old
check "services started again" test -f "$T/up"

echo "killed between two renames"
setup new
run 'eval "$(declare -f runtime_move_tree | sed "1s/runtime_move_tree/real_move/")"; N=0
     runtime_move_tree() { N=$((N+1)); [[ $N -eq 6 ]] && kill -KILL $$; real_move "$@"; }; deploy_runtime'
check "marker left" test -f "$T/opt/app.previous/.swap-in-progress"
run recover_interrupted_swap; rc=$?
check "recovery exit 0" test "$rc" = 0
for f in apps/api/dist/server.js apps/ui/dist/v node_modules/dep/v packages/shared/dist/v; do
    check "restored $f" has "$T/opt/app/$f" old
done
check "services started" test -f "$T/up"
check "recovery is idempotent" run recover_interrupted_swap

echo "terminated during the switch"
setup new
run 'eval "$(declare -f runtime_move_tree | sed "1s/runtime_move_tree/real_move/")"; N=0
     runtime_move_tree() { N=$((N+1)); [[ $N -eq 6 ]] && { kill -TERM $$; }; real_move "$@"; }; deploy_runtime'
check "old version restored by the exit guard" has "$T/opt/app/apps/api/dist/server.js" old
check "services started" test -f "$T/up"

echo "failed build (exit before the switch)"
setup; run 'mkdir -p "$RUNTIME_STAGING_DIR"; error "build failed"'; rc=$?
check "exit 1" test "$rc" = 1
check "services never stopped" bash -c '! grep -q "systemctl stop" "$T/log"'
check "old version kept" has "$T/opt/app/apps/api/dist/server.js" old
check "staging cleaned" absent "$T/opt/app.staging"

echo "second installer while one is running"
setup new
( exec 8>"$T/lock"; flock 8; PATH="$ROOT/bin:$PATH"; run deploy_runtime; exit $? ) ; rc=$?
check "refused" test "$rc" = 1
check "does not delete the other run's staging" test -d "$T/opt/app.staging"

echo "backup rotation"
setup
for i in 1 2 3 4 5 6 7; do mkdir -p "$T/data/db/backups/2025010$i-000000-x"; done
run backup_portal_database
check "5 kept" test "$(ls "$T/data/db/backups" | wc -l)" = 5
check "oldest removed" absent "$T/data/db/backups/20250101-000000-x"

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
