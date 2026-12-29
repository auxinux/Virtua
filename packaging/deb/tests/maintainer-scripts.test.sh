#!/usr/bin/env bash
# Tests of run-setup.sh and of the maintainer scripts, on copies whose absolute
# paths point into a temporary directory, with stub commands. No root needed.
#   bash packaging/deb/tests/maintainer-scripts.test.sh
set -uo pipefail

DEB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
FAILED=0 PASSED=0
check() { local what="$1"; shift; if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi; }
log_has() { grep -qF -- "$1" "$T/log"; }
log_lacks() { ! grep -qF -- "$1" "$T/log"; }
count() { grep -cF -- "$1" "$T/log" || true; }

mkdir -p "$ROOT/bin"
stub() { cat > "$ROOT/bin/$1"; chmod +x "$ROOT/bin/$1"; }
stub systemctl <<<$'#!/bin/bash\necho "systemctl $*" >> "$T/log"'
stub dpkg-query <<<$'#!/bin/bash\ncat "$T/version"'
stub id <<<$'#!/bin/bash\nexit 1'
export PATH="$ROOT/bin:$PATH"

new_case() {
    T="$(mktemp -d "$ROOT/case.XXXX")"; export T
    mkdir -p "$T/app/INSTALL" "$T/dpkg" "$T/etc" "$T/lib" "$T/run/systemd/system" "$T/bin"
    : > "$T/log"; echo 1.0 > "$T/version"; touch "$T/dpkg/lock" "$T/dpkg/lock-frontend"
}
setup_run() { # MODE
    AUXINUX_INSTALL_DIR="$T/app" AUXINUX_DPKG_DIR="$T/dpkg" AUXINUX_MODE_FILE="$T/mode" AUXINUX_STAMP_FILE="$T/stamp" \
        AUXINUX_PROGRESS_FILE="$T/progress" AUXINUX_VIRTUA_SETUP_MODE="$1" bash "$DEB/run-setup.sh" > "$T/out" 2>&1
}
installer() { { echo '#!/bin/bash'; echo 'echo "install.sh $*" >> "$T/log"'; echo "$1"; } > "$T/app/INSTALL/install.sh"; }

echo "run-setup"
new_case; touch "$T/mode"; installer 'exit 0'; setup_run update; rc=$?
check "success" test "$rc" = 0
check "stamped" test "$(cat "$T/stamp")" = 1.0
check "mode file consumed" test ! -e "$T/mode"
check "installer ran once" test "$(count 'install.sh -update')" = 1
: > "$T/log"; setup_run update
check "a boot with the same version does nothing" log_lacks install.sh

new_case; touch "$T/mode"; installer 'echo 1.1 > "$T/version"'; setup_run install; rc=$?
check "package upgraded during the run: installer runs again" test "$(count 'install.sh')" = 2
check "second pass is an update" log_has "install.sh -update"
check "stamp is the newer version" test "$(cat "$T/stamp")" = 1.1

new_case; touch "$T/mode"; installer 'exit 3'; setup_run update; rc=$?
check "exit status passed on (systemd does not retry 3)" test "$rc" = 3
check "services started" log_has "systemctl start auxinuxvirtual-api.service"
check "not stamped, mode kept for the retry" test ! -e "$T/stamp" -a -e "$T/mode"

new_case; installer '[[ "$1" == --recover ]] && exit 0; mkdir -p "$T/app.previous"; touch "$T/app.previous/.swap-in-progress"; exit 1'; setup_run update
check "interrupted switch undone before starting" log_has "install.sh --recover"

new_case; installer 'touch "$T/started"; sleep 2'
setup_run update & pid=$!
for _ in $(seq 50); do [[ -e "$T/started" ]] && break; sleep 0.1; done
pkill -TERM -P "$pid" -f run-setup.sh || kill -TERM "$pid"; wait "$pid"; rc=$?
check "terminated (timeout): failure reported" test "$rc" != 0
check "terminated (timeout): services started" log_has "systemctl start auxinuxvirtual-api.service"

new_case; installer 'exit 0'
python3 - "$T/dpkg/lock-frontend" "$T" <<'PY' &
import fcntl, os, sys, time
f = open(sys.argv[1], "w"); fcntl.lockf(f, fcntl.LOCK_EX)
open(sys.argv[2] + "/locked", "w").close(); time.sleep(4)
open(sys.argv[2] + "/log", "a").write("unlocked\n")
PY
for _ in $(seq 50); do [[ -e "$T/locked" ]] && break; sleep 0.1; done
setup_run update; wait
check "waits for dpkg without fuser" test "$(head -1 "$T/log")" = unlocked

# Copy of a maintainer script working below $T.
scripted() {
    sed -e "s#/var/lib/#$T/lib/#g" -e "s#/opt/auxinux-virtua#$T/app#g" -e "s#/etc/systemd#$T/etc#g" -e "s#/lib/systemd/system#$T/unused#g" \
        -e "s#/run/systemd/system#$T/run/systemd/system#g" -e "s#/run/auxinux#$T/run/auxinux#g" \
        -e "s#/usr/local/#$T/bin/local/#g" -e "s#/usr/bin#$T/bin#g" "$DEB/debian/$1" > "$T/$1"
    ! grep -nE '(^|[ "=])/(var|opt|etc|usr)/' "$T/$1" | grep -vE '^[0-9]+:[[:space:]]*(#|echo|printf)' | grep -v '^1:' || { echo "unsafe path left in $1"; exit 1; }
}

echo "postrm"
new_case; d="$T/lib/auxinuxvirtual"; mkdir -p "$d"/{db/backups,ssl,usb,rdp,firewall,pools/local,snapshots,images,templates,compose,my-disks} "$T/etc/system"
touch "$d/pools/local/vm.qcow2" "$d/my-disks/vm.qcow2" "$d/.install-completed" "$d/initial-admin-password" "$T/etc/system/auxinux-virtua-firewall.service"
scripted postrm
bash "$T/postrm" remove > "$T/out"; rc=$?
check "remove: exit 0" test "$rc" = 0
check "remove: data kept" test -d "$d/db" -a -f "$d/pools/local/vm.qcow2"
check "remove: firewall not loaded at the next boot" test ! -e "$T/etc/system/auxinux-virtua-firewall.service"
bash "$T/postrm" purge > "$T/out"; rc=$?
check "purge: exit 0" test "$rc" = 0
for gone in db ssl usb rdp firewall .install-completed initial-admin-password; do check "purge: $gone deleted" test ! -e "$d/$gone"; done
check "purge: default pool kept" test -f "$d/pools/local/vm.qcow2"
check "purge: pool under a custom name kept" test -f "$d/my-disks/vm.qcow2"
check "purge: twice" bash "$T/postrm" purge

echo "postinst / prerm"
new_case; mkdir -p "$T/etc/system" "$T/app/packaging/deb"; touch "$T/etc/system/auxinuxvirtual-api.service"; scripted postinst; scripted prerm
bash "$T/postinst" abort-remove 1.0; rc=$?
check "abort-remove: panel started again" log_has "systemctl start --no-block auxinuxvirtual-api.service"
: > "$T/log"; bash "$T/postinst" configure 0.8.20 > "$T/out"; rc=$?
check "configure: exit 0" test "$rc" = 0
check "configure: update mode" grep -qx "AUXINUX_VIRTUA_SETUP_MODE=update" "$T/run/auxinux-virtua-setup.env"
check "configure: start limit cleared before the start" test "$(grep -nm1 reset-failed "$T/log" | cut -d: -f1)" -lt "$(grep -nm1 'start --no-block' "$T/log" | cut -d: -f1)"
check "configure: twice" bash -c 'bash "$T/postinst" configure 0.8.20 > /dev/null'
bash "$T/prerm" upgrade 2.0
: > "$T/log"; bash "$T/prerm" remove
check "remove: running setup stopped first" test "$(head -1 "$T/log")" = "systemctl stop auxinux-virtua-setup.service"

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
