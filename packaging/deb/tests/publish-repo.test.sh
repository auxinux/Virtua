#!/usr/bin/env bash
# End-to-end test of build-deb.sh and publish-repo.sh --deploy into a temporary
# "live" directory, with a throwaway signing key. No root, no network.
# Needs dpkg-deb, apt-ftparchive (apt-utils), gpg and rsync.
#   bash packaging/deb/tests/publish-repo.test.sh
set -uo pipefail
DEB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for tool in dpkg-deb apt-ftparchive gpg rsync; do command -v "$tool" >/dev/null || { echo "missing: $tool"; exit 2; }; done
T="$(mktemp -d)"; trap 'gpgconf --kill all 2>/dev/null; rm -rf "$T"' EXIT
FAILED=0 PASSED=0
check() { local what="$1"; shift; if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi; }
export GNUPGHOME="$T/gnupg"; mkdir -m 0700 "$GNUPGHOME"
gpg --batch --quiet --passphrase '' --quick-gen-key 'Test <repo@example.invalid>' ed25519 sign never 2>/dev/null

echo "build-deb.sh"
tree="$T/src/Virtua"
mkdir -p "$tree"/{INSTALL,apps/api/src,apps/runner,apps/ui,packaging,.claude/worktrees,node_modules/x}
cp -r "$DEB" "$tree/packaging/deb"; rm -rf "$tree/packaging/deb/"{out,repo}
for f in INSTALL/{install,runtime-deploy,storage-permissions}.sh apps/api/src/server.ts apps/{runner,ui}/package.json package.json package-lock.json \
    apps/api/{.env,.env.local,.env.example,dev.sqlite,dev.sqlite-wal} .claude/settings.local.json; do echo x > "$tree/$f"; done
build() { VERSION="$1" bash "$tree/packaging/deb/build-deb.sh" --native > "$T/out" 2>&1; }
build 1.0.0; check "builds" test $? = 0
deb="$tree/packaging/deb/out/auxinux-virtua_1.0.0_amd64.deb"
dpkg-deb -c "$deb" > "$T/list"
check "no secret, database or agent worktree inside" bash -c "! grep -E '\.env$|\.env\.local|\.sqlite|\.claude|node_modules' '$T/list'"
check ".env.example still shipped" grep -q '\.env\.example' "$T/list"
rm "$tree/apps/api/src/server.ts"; build 1.0.1
check "incomplete tree refused" test $? = 1 -a ! -e "$tree/packaging/deb/out/auxinux-virtua_1.0.1_amd64.deb"
echo x > "$tree/apps/api/src/server.ts"

echo "publish-repo.sh --deploy"
pub="$T/pub" live="$T/live"
mkdir -p "$pub/out" "$live/pool/main" "$live/dists/kernel"; cp "$DEB/publish-repo.sh" "$pub/"
echo kernel > "$live/dists/kernel/InRelease"; echo k > "$live/pool/main/kernel.deb"
simple() { # name version directory
    rm -rf "$T/p"; mkdir -p "$T/p/DEBIAN" "$T/p/usr/share/$1"; head -c 200000 /dev/urandom > "$T/p/usr/share/$1/data"
    printf 'Package: %s\nVersion: %s\nArchitecture: amd64\nMaintainer: t <t@example.invalid>\nDescription: t\n' "$1" "$2" > "$T/p/DEBIAN/control"
    dpkg-deb --root-owner-group -b "$T/p" "$3/$1_$2_amd64.deb" >/dev/null
}
publish() { (cd "$pub" && env GPG_KEY_ID=repo@example.invalid DEPLOY_DIR="$live" "$@" bash publish-repo.sh --deploy) > "$T/out" 2>&1; }
index="$live/dists/virtua/main/binary-amd64/Packages"
published() { awk -v p="$1" '/^Package:/ { n = $2 } /^Version:/ && n == p { print $2 }' "$index"; }
state() { (cd "$live" && find dists -type f -exec sha256sum {} + | sort -k2); }
unchanged() { [[ "$(state)" == "$before" ]]; }
signed() { gpgv --keyring "$live/virtua-archive-keyring.gpg" "$live/dists/virtua/InRelease" >/dev/null 2>&1 && (cd "$live/dists/virtua" && awk '/^SHA256:/ { s = 1; next } /^[^ ]/ { s = 0 } s && $3 ~ /Packages/ { print $1 "  " $3 }' Release | sha256sum -c --quiet -); }

cp "$deb" "$pub/out/"; simple desktop 1.0 "$pub/out"; publish; rc=$?
check "first publication" test "$rc" = 0 -a "$(published auxinux-virtua)" = 1.0.0 -a "$(published desktop)" = 1.0
check "signed, checksums consistent" signed
build 1.1.0; cp "$tree/packaging/deb/out/auxinux-virtua_1.1.0_amd64.deb" "$pub/out/"; publish; rc=$?
check "update" test "$rc" = 0 -a "$(published auxinux-virtua)" = 1.1.0
check "still signed and consistent" signed
check "kernel suite and pool untouched" test "$(cat "$live/dists/kernel/InRelease")$(cat "$live/pool/main/kernel.deb")" = kernelk
check "older package kept for a rollback" test -f "$live/pool/main/auxinux-virtua_1.0.0_amd64.deb"
check "nothing left aside" test "$(ls -A "$live/dists" | tr '\n' ' ')" = "kernel virtua "

before="$(state)"
simple desktop 2.0 "$T"; head -c 100000 "$T/desktop_2.0_amd64.deb" > "$pub/out/desktop_2.0_amd64.deb"
publish; check "truncated package refused, live index unchanged" test $? = 1 -a "$(published desktop)" = 1.0
check "and not kept in the pool" test ! -e "$pub/repo/VIRTUA/pool/main/desktop_2.0_amd64.deb"; rm "$pub/out/desktop_2.0_amd64.deb"
simple auxinux-virtua 9.0 "$pub/out"; publish; rc=$?
check "auxinux-virtua without its sources refused" test "$rc" = 1; check "live index unchanged" unchanged; rm "$pub/out/auxinux-virtua_9.0_amd64.deb"
mv "$pub/repo" "$T/repo.saved"; mv "$pub/out/desktop_1.0_amd64.deb" "$T/"
publish; rc=$?; check "index that would lose a published package refused" test "$rc" = 1; check "live index unchanged" unchanged
mv "$pub/out/auxinux-virtua_1.1.0_amd64.deb" "$T/"; mv "$T/desktop_1.0_amd64.deb" "$pub/out/"; rm -rf "$pub/repo"
publish; rc=$?; check "going back to an older version refused" test "$rc" = 1; check "live index unchanged" unchanged
publish FORCE_INDEX=1; check "unless forced" test $? = 0 -a "$(published auxinux-virtua)" = 1.0.0
before="$(state)"; mv "$T/auxinux-virtua_1.1.0_amd64.deb" "$pub/out/"; mkdir "$T/bin"
printf '#!/bin/bash\n[[ "$*" == *pool/main* ]] && exit 23\nexec %s "$@"\n' "$(command -v rsync)" > "$T/bin/rsync"; chmod +x "$T/bin/rsync"
publish PATH="$T/bin:$PATH"; rc=$?; check "failed package upload: index not switched" test "$rc" != 0; check "live index unchanged" unchanged
printf '#!/bin/bash\n[[ "$*" == *--exchange* ]] && exit 1\nexec %s "$@"\n' "$(command -v mv)" > "$T/bin/mv"; chmod +x "$T/bin/mv"; rm "$T/bin/rsync"
publish PATH="$T/bin:$PATH"; check "without mv --exchange" test $? = 0 -a "$(published auxinux-virtua)" = 1.1.0
check "nothing left aside" test "$(ls -A "$live/dists" | tr '\n' ' ')" = "kernel virtua "

echo; echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
