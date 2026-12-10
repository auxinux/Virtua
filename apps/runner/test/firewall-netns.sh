#!/usr/bin/env bash
# =============================================================================
#  Real-kernel firewall test — no root, no change to the machine's firewall.
#
#  Runs apps/runner/test/firewall-netns.mts inside a private user + network
#  namespace (unshare -rn). Inside it, a "host" netns gets an "Internet" peer
#  and a "guest VM" peer over veth pairs; real TCP connections (IPv4 + IPv6)
#  check what the generated rules really let through.
#
#  Requirements: unprivileged user namespaces, python3, node + tsx (repo deps),
#  nft / iptables-nft. Without them installed, point NFT_ROOT to a directory
#  where the Debian packages were extracted (dpkg -x):
#     apt-get download nftables libnftables1 libnftnl11 libmnl0 libjansson4 \
#        libedit2 libxtables12 iptables libip4tc2 libip6tc2 \
#        libnetfilter-conntrack3 libnfnetlink0 libbsd0 libmd0
#     for f in *.deb; do dpkg -x "$f" "$NFT_ROOT"; done
#
#  Usage:  apps/runner/test/firewall-netns.sh            (from the repo root)
#          NFT_ROOT=/path/to/extracted apps/runner/test/firewall-netns.sh
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "${HERE}/../../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/virtua-fw-test.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT
BIN="${WORK}/bin"
mkdir -p "${BIN}" "${WORK}/firewall" "${WORK}/systemd"

wrap() { # wrap <name> <command...>
    local name="$1"; shift
    printf '#!/bin/sh\n%s "$@"\n' "$*" > "${BIN}/${name}"
    chmod +x "${BIN}/${name}"
}

if [[ -n "${NFT_ROOT:-}" ]]; then
    LIBS="${NFT_ROOT}/usr/lib/x86_64-linux-gnu:${NFT_ROOT}/lib/x86_64-linux-gnu"
    ENVP="env LD_LIBRARY_PATH=${LIBS} XTABLES_LIBDIR=${NFT_ROOT}/usr/lib/x86_64-linux-gnu/xtables"
    wrap nft "${ENVP} ${NFT_ROOT}/usr/sbin/nft"
    for t in iptables ip6tables iptables-restore ip6tables-restore iptables-save ip6tables-save; do
        wrap "$t" "${ENVP} ${NFT_ROOT}/usr/sbin/xtables-nft-multi ${t}"
    done
fi
# systemd is not reachable from the namespace: record the calls instead.
wrap systemctl "echo systemctl >> ${WORK}/systemd/calls; true"
wrap systemd-run "echo systemd-run >> ${WORK}/systemd/calls; true"

# sshd's journal: the SSH guard follows this file (the test appends sshd lines to it).
: > "${WORK}/sshd.log"
printf '#!/bin/sh\nexec tail -n 0 -F %s 2>/dev/null\n' "${WORK}/sshd.log" > "${BIN}/journalctl"
chmod +x "${BIN}/journalctl"
# A listener whose process name is "sshd" (custom SSH port detected through ss).
mkdir -p "${WORK}/fake-sshd" && ln -s "$(command -v python3)" "${WORK}/fake-sshd/sshd"

export PATH="${BIN}:${PATH}"
export VIRTUA_TEST_WORK="${WORK}"
export AUXINUX_FIREWALL_DIR="${WORK}/firewall"
export AUXINUX_SYSTEMD_UNIT_DIR="${WORK}/systemd"
export VIRTUA_REPO="${REPO}"

exec unshare -rn "${REPO}/node_modules/.bin/tsx" "${HERE}/firewall-netns.mts"
