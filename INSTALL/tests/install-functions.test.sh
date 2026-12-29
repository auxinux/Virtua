#!/usr/bin/env bash
# Tests of functions extracted from INSTALL/install.sh (DNS fallback, ufw rules,
# SSH ports, sysctl file) with stub commands. Touches nothing on the host.
#   bash INSTALL/tests/install-functions.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${HERE}/../install.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
FAILED=0 PASSED=0
check() { local what="$1"; shift; if "$@"; then PASSED=$((PASSED + 1)); echo "  ok   $what"; else FAILED=$((FAILED + 1)); echo "  FAIL $what"; fi; }
log_has() { grep -qxF -- "$1" "$T/log"; }
log_lacks() { ! grep -qF -- "$1" "$T/log"; }

fn() { local name; for name in "$@"; do sed -n "/^${name}() {/,/^}/p" "$SRC"; done; }
mkdir -p "$ROOT/bin"
stub() { cat > "$ROOT/bin/$1"; chmod +x "$ROOT/bin/$1"; }
new_case() { T="$(mktemp -d "$ROOT/case.XXXX")"; export T; mkdir -p "$T/app/apps/api" "$T/data/ssl"; : > "$T/log"; }
run() { # functions... -- code
    local names=(); while [[ "$1" != -- ]]; do names+=("$1"); shift; done; shift
    { echo 'set -euo pipefail
        INSTALL_DIR="$T/app"; AUXINUX_DATA_DIR="$T/data"; AUXINUX_PORT=8441; INSTALL_TMP_DIR="$T"
        info() { echo "I $*"; }; warn() { echo "W $*"; }; step() { :; }; error() { echo "E $*"; exit 1; }'
      sed -n '/^runtime_env_value() {/,/^}/p' "${HERE}/../runtime-deploy.sh"
      fn read_env_value backup_file_if_exists "${names[@]}"; echo "$1"; } > "$T/run.sh"
    PATH="$ROOT/bin:$PATH" bash "$T/run.sh" > "$T/out" 2>&1
}

echo "DNS fallback"
stub getent <<'S'
#!/bin/bash
[[ -f "$T/dns-ok" ]] || { [[ -f "$T/dns-public-ok" ]] && grep -q 1.1.1.1 "$T/resolv.conf"; }
S
stub systemctl <<'S'
#!/bin/bash
echo "systemctl $*" >> "$T/log"
[[ "$*" == *ssh.socket* && -f "$T/ssh.socket" ]] || exit 1
[[ "$1" == show ]] && cat "$T/ssh.socket"
exit 0
S
dns() { run ensure_host_dns_resolution resolv_conf_owner resolv_conf_is_managed -- 'RESOLV_CONF_PATH="$T/resolv.conf"; RESOLVED_DROPIN="$T/dropin"; ensure_host_dns_resolution'; }
new_case; printf 'search corp.lan\nnameserver 10.0.0.53\n' > "$T/resolv.conf"; cp "$T/resolv.conf" "$T/orig"
dns; rc=$?
check "outage: run stops" test "$rc" = 1
check "outage: resolv.conf restored" cmp -s "$T/orig" "$T/resolv.conf"
new_case; printf 'search corp.lan\nnameserver 10.0.0.53\n' > "$T/resolv.conf"; touch "$T/dns-public-ok"
dns; rc=$?
check "public resolvers work: run continues" test "$rc" = 0
check "the site's resolver stays first" test "$(grep -m1 nameserver "$T/resolv.conf")" = "nameserver 10.0.0.53"
check "search domain kept" grep -q '^search corp.lan' "$T/resolv.conf"
new_case; touch "$T/dns-public-ok"; dns; rc=$?
check "no resolv.conf at all: created" test "$rc" = 0 -a -s "$T/resolv.conf"

echo "SSH ports"
stub sshd <<'S'
#!/bin/bash
[[ -f "$T/sshd-T" ]] && cat "$T/sshd-T"
S
stub ss <<'S'
#!/bin/bash
cat "$T/ss" 2>/dev/null; exit 0
S
ports() { run detect_ssh_ports -- 'detect_ssh_ports'; tr '\n' ' ' < "$T/out"; }
new_case; printf 'port 2222\nport 22\naddressfamily any\n' > "$T/sshd-T"
check "sshd -T" test "$(ports)" = "22 2222 "
new_case; printf '0.0.0.0:2200 (Stream)\n[::]:2200 (Stream)\n' > "$T/ssh.socket"
check "ssh.socket" test "$(ports)" = "2200 "
new_case; printf 'LISTEN 0 128 0.0.0.0:2022 0.0.0.0:* users:(("sshd",pid=1,fd=3))\nLISTEN 0 128 127.0.0.1:6010 0.0.0.0:* users:(("sshd",pid=2,fd=3))\n' > "$T/ss"
check "listening sockets, loopback ignored" test "$(ports)" = "2022 "

echo "ufw"
stub ufw <<'S'
#!/bin/bash
case "$*" in
    "show added") cat "$T/added" 2>/dev/null ;;
    status) echo "Status: $(cat "$T/status" 2>/dev/null || echo inactive)" ;;
    *) echo "ufw $*" >> "$T/log" ;;
esac
S
fw() { run ufw_rule_covers_port ufw_ensure_admin_port detect_ssh_ports ufw_has_blanket_rule configure_firewall -- configure_firewall; }
new_case; echo "port 2222" > "$T/sshd-T"; fw; rc=$?
check "exit 0" test "$rc" = 0
check "custom SSH port opened" log_has "ufw allow 2222/tcp comment SSH"
check "22 not opened when sshd is elsewhere" log_lacks "allow 22/tcp"
check "web port opened" log_has "ufw allow 8441/tcp comment AuxiNux Web UI"
new_case; echo "AUXINUX_PORT=9443" > "$T/app/apps/api/.env"; fw
check "custom panel port opened" log_has "ufw allow 9443/tcp comment AuxiNux Web UI"
check "unknown sshd: 22" log_has "ufw allow 22/tcp comment SSH"
new_case; echo active > "$T/status"; echo "port 22" > "$T/sshd-T"; echo "ufw allow from 198.51.100.7" > "$T/added"; fw
check "SSH restricted by a source rule is not reopened to everyone" log_lacks "allow 22/tcp"
new_case; echo active > "$T/status"; echo "port 22" > "$T/sshd-T"; echo "ufw allow 443/tcp" > "$T/added"; fw
check "unrelated rule: SSH ensured" log_has "ufw allow 22/tcp comment SSH"
legacy="ufw allow 443/tcp comment 'AuxiNux HTTPS'"
new_case; echo "$legacy" > "$T/added"; fw
check "old 443 rule removed without certificate" log_has "ufw delete allow 443/tcp"
new_case; echo "$legacy" > "$T/added"; echo x > "$T/data/ssl/cert.pem"; echo x > "$T/data/ssl/key.pem"; fw
check "443 kept while the panel serves HTTPS" log_lacks "delete allow 443"
new_case; echo "$legacy" > "$T/added"; echo "port 443" > "$T/sshd-T"; fw
check "443 kept when sshd listens there" log_lacks "delete allow 443"

echo "sysctl"
stub ip <<'S'
#!/bin/bash
cat "$T/routes" 2>/dev/null; exit 0
S
ctl() { run kernel_ra_interfaces write_sysctl_config -- 'SYSCTL_CONF="$T/99.conf"; PROC_IPV6_CONF="$T/conf"; write_sysctl_config'; }
new_case; mkdir -p "$T/conf/eth0" "$T/conf/nm0" "$T/conf/v.10"; echo 1 > "$T/conf/eth0/accept_ra"; echo 0 > "$T/conf/nm0/accept_ra"; echo 1 > "$T/conf/v.10/accept_ra"
printf 'default via fe80::1 dev eth0 proto ra metric 1024 expires 1700sec\ndefault via fe80::1 dev nm0 proto ra metric 100\ndefault via fe80::2 dev v.10 proto ra metric 1024\n' > "$T/routes"
ctl; rc=$?
check "exit 0" test "$rc" = 0
check "accept_ra=2 applied before forwarding" test "$(cat "$T/conf/eth0/accept_ra")" = 2
check "and recorded" grep -qx 'net/ipv6/conf/eth0/accept_ra = 2' "$T/99.conf"
check "interface name with a dot" grep -qx 'net/ipv6/conf/v.10/accept_ra = 2' "$T/99.conf"
check "NetworkManager/networkd interface left alone" bash -c '! grep -q nm0 "$T/99.conf"'
: > "$T/routes"; ctl
check "kept by the next update" grep -qx 'net/ipv6/conf/eth0/accept_ra = 2' "$T/99.conf"
check "forwarding still set" grep -qx 'net.ipv6.conf.all.forwarding = 1' "$T/99.conf"
new_case; ctl; check "IPv4-only host" test "$(wc -l < "$T/99.conf")" = 4

echo "netguard (generated script)"
stub logger <<<'#!/bin/bash'
stub arping <<<$'#!/bin/bash\nexit 1'
stub ping <<<$'#!/bin/bash\nexit 1'
stub sleep <<<'#!/bin/bash'
stub dhclient <<<$'#!/bin/bash\necho "dhclient $*" >> "$T/log"'
stub ip <<<$'#!/bin/bash\necho "ip $*" >> "$T/log"'
guard() {
    sed -n "/<<GUARD\$/,/^GUARD\$/p" "$SRC" | sed "1d;\$d" > "$T/tpl"
    ( uplink=eth0 gateway=192.0.2.1; eval "cat <<TPL_END
$(cat "$T/tpl")
TPL_END" ) > "$T/guard.sh"
    mkdir -p "$T/ifd"
    bash -n "$T/guard.sh" && NETGUARD_CFG_DIR="$T/ifd" PATH="$ROOT/bin:$PATH" bash "$T/guard.sh"
}
new_case; mkdir "$T/ifd"
printf 'auto vmbr0\niface vmbr0 inet static\n    address 192.0.2.10/24\n    gateway 192.0.2.254\n' > "$T/ifd/auxinuxvirtual-bridge-vmbr0.cfg"
guard
up="$T/ifd/auxinuxvirtual-uplink-eth0.cfg"
check "static host: persistent static stanza" grep -qx '    address 192.0.2.10/24' "$up"
check "static host: gateway" grep -qx '    gateway 192.0.2.254' "$up"
check "static host: address put back live" log_has "ip addr add 192.0.2.10/24 dev eth0"
check "static host: no DHCP" log_lacks dhclient
check "bridge file disabled" test ! -e "$T/ifd/auxinuxvirtual-bridge-vmbr0.cfg"
new_case; mkdir "$T/ifd"; printf 'auto vmbr0\niface vmbr0 inet dhcp\n' > "$T/ifd/auxinuxvirtual-bridge-vmbr0.cfg"
guard; up="$T/ifd/auxinuxvirtual-uplink-eth0.cfg"
check "DHCP host: persistent DHCP stanza" grep -qx 'iface eth0 inet dhcp' "$up"
check "DHCP host: lease requested" log_has "dhclient -4 -nw eth0"

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ "$FAILED" -eq 0 ]]
