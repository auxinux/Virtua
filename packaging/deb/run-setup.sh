#!/usr/bin/env bash
# =============================================================================
#  auxinux-virtua-setup — invoked by auxinux-virtua-setup.service
#
#  Runs the bundled install.sh in the right mode AFTER the apt transaction has
#  released the dpkg lock. This is what makes `apt install/upgrade auxinux-virtua`
#  behave exactly like:  tar xzf release.tar.gz && bash INSTALL/install.sh [mode]
# =============================================================================
set -euo pipefail

INSTALL_DIR="/opt/auxinux-virtua"
MODE="${AUXINUX_VIRTUA_SETUP_MODE:-update}"
PROGRESS_FILE="${AUXINUX_PROGRESS_FILE:-/run/auxinux-virtua-setup.progress}"
PROGRESS_START_TS="$(date +%s 2>/dev/null || echo 0)"

log() { echo "[auxinux-virtua-setup] $*"; }

write_progress() {
    local status="$1" step="$2" total="$3" pct="$4" label="$5"
    {
        echo "step=${step}"
        echo "total=${total}"
        echo "pct=${pct}"
        echo "status=${status}"
        echo "mode=${MODE}"
        echo "started=${PROGRESS_START_TS}"
        echo "ts=$(date +%s 2>/dev/null || echo 0)"
        echo "label=${label}"
    } > "${PROGRESS_FILE}.tmp" 2>/dev/null \
        && mv -f "${PROGRESS_FILE}.tmp" "${PROGRESS_FILE}" 2>/dev/null || true
}

[[ -f "${INSTALL_DIR}/INSTALL/install.sh" ]] || {
    log "FATAL: ${INSTALL_DIR}/INSTALL/install.sh not found"
    write_progress failed 0 24 0 "${INSTALL_DIR}/INSTALL/install.sh not found"
    exit 1
}

# Wait for any in-progress apt/dpkg transaction to release the lock so our own
# apt calls inside install.sh don't fail. install.sh also passes
# DPkg::Lock::Timeout, this is a belt-and-braces guard with a hard ceiling.
wait_for_apt_lock() {
    local waited=0
    while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 \
       || fuser /var/lib/dpkg/lock >/dev/null 2>&1; do
        [[ $waited -ge 600 ]] && { log "apt lock still held after 600s — proceeding anyway"; break; }
        if [[ $waited -eq 0 ]]; then
            log "waiting for apt/dpkg lock to be released…"
        fi
        write_progress running 0 24 0 "Waiting for apt/dpkg lock (${waited}s)"
        sleep 3; waited=$((waited + 3))
    done
}

case "$MODE" in
    install|update|repair|reset|clean) ;;
    *) log "Unknown mode '${MODE}', defaulting to update"; MODE="update" ;;
esac

# The unit stays enabled so a provisioning cut by a reboot resumes at boot.
# But once this package version was provisioned successfully, a boot (no
# one-shot mode file from the maintainer scripts) must NOT re-run a full
# update: it stopped the API/runner at every reboot and, offline, could leave
# them down — on a remote-only server that is the web console gone.
STAMP_FILE="/var/lib/auxinux-virtua-setup.done"
PKG_VERSION="$(dpkg-query -W -f='${Version}' auxinux-virtua 2>/dev/null || true)"
if [[ ! -f /run/auxinux-virtua-setup.env && -n "$PKG_VERSION" && -f "$STAMP_FILE" \
      && "$(cat "$STAMP_FILE" 2>/dev/null)" == "$PKG_VERSION" && "${AUXINUX_VIRTUA_SETUP_FORCE:-0}" != "1" ]]; then
    log "Version ${PKG_VERSION} already provisioned — nothing to do at boot."
    exit 0
fi

# Whatever happens below, never leave the management services stopped.
restart_services_on_failure() {
    local rc=$?
    if [[ $rc -ne 0 ]]; then
        log "Provisioning failed (exit ${rc}) — making sure the runner and the API are running"
        systemctl start auxinuxvirtual-runner.service 2>/dev/null || true
        systemctl start auxinuxvirtual-api.service 2>/dev/null || true
    fi
}
trap restart_services_on_failure EXIT

log "Provisioning AuxiNux Virtua (mode: ${MODE})…"
write_progress running 0 24 0 "Starting setup service"
wait_for_apt_lock
write_progress running 0 24 0 "Launching installer"

# install.sh expects to be run from a checkout; it derives INSTALL_DIR from its
# own path, so calling it by absolute path is correct.
if [[ "$MODE" == "install" ]]; then
    bash "${INSTALL_DIR}/INSTALL/install.sh"
else
    bash "${INSTALL_DIR}/INSTALL/install.sh" "-${MODE}"
fi

# Consume the one-shot mode file so a manual `systemctl start` later defaults to update.
rm -f /run/auxinux-virtua-setup.env 2>/dev/null || true
[[ -n "$PKG_VERSION" ]] && echo "$PKG_VERSION" > "$STAMP_FILE" 2>/dev/null || true
log "Provisioning finished (mode: ${MODE})."
