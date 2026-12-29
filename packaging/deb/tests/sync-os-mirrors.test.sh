#!/usr/bin/env bash
# Tests of the translation refresh of packaging/deb/sync-os-mirrors.sh against
# a file:// upstream. No root, no network.
#   bash packaging/deb/tests/sync-os-mirrors.test.sh
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../sync-os-mirrors.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
FAILED=0 PASSED=0
check() { local what="$1"; shift; if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi; }
fn() { local n; for n in "$@"; do sed -n "/^$n() {/,/^}/p" "$SRC"; done; }
UP="$T/up/dists/trixie/main/i18n" DOWN="$T/down/dists/trixie/main/i18n"
mkdir -p "$UP" "$DOWN"
# Upstream only serves the .bz2, but Release also lists the plain file.
upstream() {
    printf '%s\n' "$1" | tee "$T/plain" | bzip2 -c > "$UP/Translation-fr.bz2"
    { echo "Suite: stable"; echo "MD5Sum:"; echo " 00000000000000000000000000000000 5 main/i18n/Translation-fr.bz2"; echo "SHA256:"
      echo " $(sha256sum < "$T/plain" | cut -d' ' -f1) 5 main/i18n/Translation-fr"
      echo " $(sha256sum < "$UP/Translation-fr.bz2" | cut -d' ' -f1) 5 main/i18n/Translation-fr.bz2"; } > "$T/down/dists/trixie/Release"
}
sync() {
    { echo 'set -euo pipefail; info() { echo "$*"; }; METHOD=file; TIMEOUT=5'
      fn i18n_release_sha256 i18n_file_matches fetch_i18n_path sync_i18n_from_release
      echo "sync_i18n_from_release Debian '' '${T#/}/up' '$T/down' trixie"; } | bash > "$T/out" 2>&1
}
upstream one; sync
check "first download" test "$(cat "$DOWN/Translation-fr")" = one
stamp="$(stat -c %Y.%i "$DOWN/Translation-fr")"; sync
check "current file not downloaded again" test "$(stat -c %Y.%i "$DOWN/Translation-fr")" = "$stamp"
upstream two; sync
check "compressed file follows the new Release" cmp -s "$UP/Translation-fr.bz2" "$DOWN/Translation-fr.bz2"
check "plain file follows the new Release" test "$(cat "$DOWN/Translation-fr")" = two
upstream three; echo corrupted > "$UP/Translation-fr.bz2"; sync; rc=$?
check "corrupted download refused, sync goes on" test "$rc" = 0 -a "$(cat "$DOWN/Translation-fr")" = two
check "and reported" grep -q WARNING "$T/out"
check "no temporary file left" test -z "$(find "$T/down" -name '*.tmp')"

{ echo 'info() { echo "$*"; }; debmirror() { return 4; }; BASE_OPTS=(x)'; fn run_debmirror; echo 'if ! run_debmirror a b; then echo failed; fi'; } | bash > "$T/out"
check "a failed debmirror is not reported as finished" test "$(tail -1 "$T/out")" = failed -a "$(grep -c Finished "$T/out")" = 0
echo; echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
