#!/usr/bin/env bash
# Tests of functions extracted from INSTALL/vdm-install.sh, with stub commands
# and temporary directories. Touches nothing on the host; no root needed.
#   bash INSTALL/tests/vdm-install.test.sh
set -uo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../vdm-install.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
FAILED=0 PASSED=0
check() { local what="$1"; shift; if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi; }
log_has() { grep -qF -- "$1" "$T/log"; }
fn() {
    local name
    for name in "$@"; do
        # Its nftables heredoc has a "}" in column 0.
        if [[ "$name" == configure_container_firewall ]]; then
            sed -n "/^${name}() {/,/^start_container_vdm_service/p" "$SRC" | sed '$d'
        else
            sed -n "/^${name}() {/,/^}/p" "$SRC"
        fi
    done
}

mkdir -p "$ROOT/bin"
stub() { cat > "$ROOT/bin/$1"; chmod +x "$ROOT/bin/$1"; }
stub systemctl <<<$'#!/bin/bash\necho "systemctl $* [$(cat "$T/app/v" 2>/dev/null)]" >> "$T/log"'
stub sshd <<<$'#!/bin/bash\n[[ -f "$T/sshd-T" ]] && cat "$T/sshd-T"'
stub sqlite3 <<'S'
#!/bin/bash
[[ -f "$T/sqlite-fails" ]] && exit 1
t="${!#}"; t="${t#.backup }"; echo copy > "$(tr -d "'" <<<"$t")"
S
new_case() { T="$(mktemp -d "$ROOT/case.XXXX")"; export T; : > "$T/log"; mkdir -p "$T/data"; }
run() { # functions... -- code
    local names=(); while [[ "$1" != -- ]]; do names+=("$1"); shift; done; shift
    { echo 'set -euo pipefail
        info() { echo "I $*"; }; warn() { echo "W $*"; }; success() { :; }; step() { :; }; error() { echo "E $*"; exit 1; }
        MODE=update; VDM_PORT=8440; LXC_IPV4=dhcp; LXC_GATEWAY=""; LXC_ROOT_DIR="$T/ct"; VDM_DATA_DIR="$T/data"
        VDM_APP_DIR="$T/app"; INSTALL_DIR="$T/app.new"; VDM_SWITCHED=0; PROJECT_VERSION=new; FIREWALL_ENABLED=1; NFTABLES_CONF="$T/nftables.conf"
        write_lxc_resolver_config() { touch "$T/resolver-written"; }'
      fn "${names[@]}"; echo "$1"; } > "$T/run.sh"
    PATH="$ROOT/bin:$PATH" bash "$T/run.sh" > "$T/out" 2>&1
}

echo "container network on update"
net() { run keep_existing_lxc_network configure_lxc_guest_network -- "$1 configure_lxc_guest_network"; }
nf=ct/rootfs/etc/systemd/network/10-auxinux-vdm.network
lxc_static() { mkdir -p "$T/ct/rootfs/etc/systemd/network"; printf 'lxc.net.0.ipv4.address = 192.0.2.50/24\nlxc.net.0.ipv4.gateway = 192.0.2.1\n' > "$T/ct/config"; }
new_case; lxc_static; printf '[Network]\nDHCP=no\nAddress=192.0.2.50/24\n#mine\n' > "$T/$nf"; cp "$T/$nf" "$T/orig"; net ""
check "static configuration untouched" cmp -s "$T/orig" "$T/$nf"
check "resolver untouched" test ! -e "$T/resolver-written"
new_case; lxc_static; printf '[Network]\nDHCP=ipv4\n' > "$T/$nf"; net ""
check "static container turned to DHCP by an old update: repaired" grep -qx 'Address=192.0.2.50/24' "$T/$nf"
new_case; mkdir -p "$T/ct/rootfs/etc/systemd/network"; : > "$T/ct/config"; printf '[Network]\nDHCP=ipv4\n#mine\n' > "$T/$nf"; net ""
check "DHCP container untouched" grep -qx '#mine' "$T/$nf"
new_case; mkdir -p "$T/ct"; : > "$T/ct/config"; net "MODE=install;"
check "new container: DHCP written" grep -qx 'DHCP=ipv4' "$T/$nf"

echo "listening port"
port() { run adopt_configured_vdm_port -- "$1 adopt_configured_vdm_port \"\$T/ct\"; echo \"P\$VDM_PORT\""; tail -1 "$T/out"; }
new_case; mkdir -p "$T/ct/etc/systemd/system"
check "default" test "$(port "")" = P8440
echo '#AUXINUX_VDM_PORT=8440' > "$T/ct/etc/auxinux-vdm.env"; echo 'Environment=AUXINUX_VDM_PORT=9000' > "$T/ct/etc/systemd/system/auxinux-vdm.service"
check "unit" test "$(port "")" = P9000
echo 'AUXINUX_VDM_PORT=443' >> "$T/ct/etc/auxinux-vdm.env"
check "env file wins" test "$(port "")" = P443

echo "container firewall"
fw() { run configure_container_firewall -- "$1 configure_container_firewall"; }
new_case; echo "port 2222" > "$T/sshd-T"; echo "flush ruleset" > "$T/nftables.conf"; fw ""
check "custom SSH port allowed" grep -q 'tcp dport { 2222 } accept' "$T/nftables.conf"
check "VDM port allowed" grep -q 'tcp dport 8440 accept' "$T/nftables.conf"
echo "    tcp dport 443 accept # proxy" >> "$T/nftables.conf"; cp "$T/nftables.conf" "$T/orig"; fw ""
check "customised file kept by an update" cmp -s "$T/orig" "$T/nftables.conf"
fw "VDM_PORT=844;"
check "a different port is not mistaken for it" grep -q 'tcp dport 844 accept' "$T/nftables.conf"
command -v nft >/dev/null && check "nft accepts the syntax" unshare -Urn nft -c -f "$T/nftables.conf"

echo "switch and rollback"
release() { mkdir -p "$T/$1/apps/vdm/dist"; echo x > "$T/$1/apps/vdm/dist/server.js"; echo "$2" > "$T/$1/v"; }
sw() { run backup_vdm_database activate_vdm_release rollback_vdm_release -- "$1"; }
v() { cat "$T/app/v" 2>/dev/null; }
new_case; release app old; release app.new new; echo db > "$T/data/vdm.sqlite"; sw 'activate_vdm_release; pwd; echo "$INSTALL_DIR"'
check "new release in place" test "$(v)" = new
check "previous kept until it is healthy" test "$(cat "$T/app.previous/v")" = old
check "database backed up" test "$(cat "$T"/data/backups/vdm-*.sqlite)" = copy
check "current directory is the release" test "$(sed -n '$p' "$T/out")" = "$T/app" -a "$(tail -2 "$T/out" | head -1)" = "$T/app"
sw 'INSTALL_DIR="$T/app"; rollback_vdm_release'
check "rollback" test "$(v)" = old
check "previous version started" log_has "systemctl start auxinux-vdm [old]"
new_case; release app old; release app.new new; echo db > "$T/data/vdm.sqlite"; touch "$T/sqlite-fails"; sw activate_vdm_release; rc=$?
check "no backup, no switch" test "$rc" = 1 -a "$(v)" = old
check "running version never stopped" bash -c '! grep -q "systemctl stop" "$T/log"'
new_case; release app.previous old; release app.new new; sw 'rollback_vdm_release'
check "cut between the renames: previous restored" test "$(v)" = old

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
