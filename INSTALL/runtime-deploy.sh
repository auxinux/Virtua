#!/usr/bin/env bash
# =============================================================================
#  AuxiNux Virtua — runtime deployment helpers, sourced by install.sh.
#
#  A Virtua host sits in a datacenter without a screen: a failed update must
#  leave the previous version running. Up to 0.8.20 the installer stopped the
#  API and the runner, deleted dist/ and part of node_modules, and only then
#  ran `npm install` and the build in place: no network, a full disk or a build
#  error left a panel that could not start again.
#
#  What happens now:
#    1. everything is installed and compiled in <install dir>.staging while the
#       running version is untouched;
#    2. services stop, the database is copied, the compiled trees are swapped
#       with renames (the old ones wait in <install dir>.previous);
#    3. services start and must answer; otherwise the previous trees come back.
#  An interruption between two renames (power cut, kill) leaves a marker that
#  makes the next run, or run-setup.sh, put the previous version back first.
#
#  Database migrations only add tables and columns, so the previous version
#  keeps working on a migrated database: a rollback never touches the database.
#  The copies are in <data dir>/db/backups for a manual restore.
#
#  Expects from the caller: INSTALL_DIR, AUXINUX_DATA_DIR, AUXINUX_PORT,
#  AUXINUX_RUNNER_SOCK, info/warn/success/step/error and read_env_value.
# =============================================================================

RUNTIME_STAGING_DIR="${INSTALL_DIR}.staging"
RUNTIME_PREVIOUS_DIR="${INSTALL_DIR}.previous"
RUNTIME_SWAP_MARKER="${RUNTIME_PREVIOUS_DIR}/.swap-in-progress"
RUNTIME_MIN_FREE_MB="${AUXINUX_MIN_FREE_MB:-1000}"
RUNTIME_HEALTH_TIMEOUT="${AUXINUX_HEALTH_TIMEOUT:-150}"
RUNTIME_DB_BACKUPS_KEPT=5
# 1 from the moment the services are stopped until they were started again.
RUNTIME_SERVICES_DOWN=0
# Exit status of a run that ended on the previous version: retrying the same
# package would only cause the same outage again (see auxinux-virtua-setup).
RUNTIME_EXIT_ROLLED_BACK=3

# One installer at a time: the setup unit after an apt upgrade and a manual run
# would otherwise build and switch in the same directories. Only the holder of
# the lock may clean up or roll back (runtime_exit_guard).
RUNTIME_LOCK_FILE="${RUNTIME_LOCK_FILE:-/run/auxinux-virtua-install.lock}"
RUNTIME_LOCK_HELD=0
acquire_install_lock() {
    exec 9>"$RUNTIME_LOCK_FILE"
    flock -w 5 9 || error "Another Virtua installation is running (journalctl -fu auxinux-virtua-setup). Wait for it to finish."
    RUNTIME_LOCK_HELD=1
}

runtime_env_value() { # key default
    local value
    value="$(read_env_value "${INSTALL_DIR}/apps/api/.env" "$1")"
    printf '%s' "${value:-$2}"
}

# Compiled trees and dependencies below $1, as relative paths.
runtime_paths() {
    local root="$1" candidate
    for candidate in "$root"/node_modules \
                     "$root"/packages/*/node_modules "$root"/packages/*/dist \
                     "$root"/apps/*/node_modules "$root"/apps/*/dist; do
        if [[ -e "$candidate" || -L "$candidate" ]]; then
            printf '%s\n' "${candidate#"$root"/}"
        fi
    done
    return 0
}

runtime_move_tree() { # rel from_root to_root
    local rel="$1" from="$2" to="$3"
    mkdir -p "$(dirname "$to/$rel")" && rm -rf -- "${to:?}/$rel" && mv -- "$from/$rel" "$to/$rel"
}

# Put the previous version back. Safe to repeat: a tree is only replaced when
# its previous copy is really there.
rollback_runtime() {
    [[ -d "$RUNTIME_PREVIOUS_DIR" ]] || return 1
    local rel rc=0
    touch "$RUNTIME_SWAP_MARKER" || true
    while IFS= read -r rel; do
        [[ -n "$rel" ]] || continue
        runtime_move_tree "$rel" "$RUNTIME_PREVIOUS_DIR" "$INSTALL_DIR" || rc=1
    done <<<"$(runtime_paths "$RUNTIME_PREVIOUS_DIR")"
    # Kept, with its marker, when something could not be moved back.
    [[ "$rc" -eq 0 ]] && rm -rf -- "$RUNTIME_PREVIOUS_DIR"
    return "$rc"
}

# An earlier run was cut between two renames: the tree mixes two versions.
# Needs neither network nor npm, so it runs before anything that can fail.
recover_interrupted_swap() {
    [[ -f "$RUNTIME_SWAP_MARKER" ]] || return 0
    warn "An earlier update was interrupted while switching versions; restoring the previous version"
    if rollback_runtime; then
        start_runtime_services || true
        success "Previous version restored"
    else
        warn "The previous version could not be fully restored from ${RUNTIME_PREVIOUS_DIR}"
    fi
    return 0
}

swap_runtime_in() {
    local rel
    rm -rf -- "$RUNTIME_PREVIOUS_DIR" || return 1
    mkdir -m 0700 "$RUNTIME_PREVIOUS_DIR" || return 1
    touch "$RUNTIME_SWAP_MARKER" || return 1
    while IFS= read -r rel; do
        [[ -n "$rel" ]] || continue
        runtime_move_tree "$rel" "$INSTALL_DIR" "$RUNTIME_PREVIOUS_DIR" || return 1
    done <<<"$(runtime_paths "$INSTALL_DIR")"
    while IFS= read -r rel; do
        [[ -n "$rel" ]] || continue
        runtime_move_tree "$rel" "$RUNTIME_STAGING_DIR" "$INSTALL_DIR" || return 1
    done <<<"$(runtime_paths "$RUNTIME_STAGING_DIR")"
    rm -f -- "$RUNTIME_SWAP_MARKER"
}

# Free space is checked before anything starts: a disk filled by the build
# would hurt the running guests too.
check_runtime_free_space() {
    local avail
    avail="$(df -Pm "$(dirname "$INSTALL_DIR")" 2>/dev/null | awk 'NR == 2 { print $4 }')"
    [[ "$avail" =~ ^[0-9]+$ ]] || return 0
    if (( avail < RUNTIME_MIN_FREE_MB )); then
        error "Only ${avail} MB free on the filesystem of ${INSTALL_DIR}; ${RUNTIME_MIN_FREE_MB} MB are needed to build the new version. Nothing was changed. Free some space and rerun."
    fi
}

# Sibling directory, not a subdirectory: TypeScript also loads the @types of
# every parent node_modules, i.e. those of the version being replaced.
prepare_runtime_staging() {
    check_runtime_free_space
    rm -rf -- "$RUNTIME_STAGING_DIR"
    mkdir -m 0755 "$RUNTIME_STAGING_DIR"
    rsync -a --chown=root:root \
        --exclude='node_modules' --exclude='dist' --exclude='*.env' \
        --exclude='/.git' --exclude='/.claude' --exclude='/Desktop_client' \
        --exclude='/packaging/deb/out' --exclude='/packaging/deb/repo' \
        "${INSTALL_DIR}/" "${RUNTIME_STAGING_DIR}/"
}

# Consistent copy of the portal database, taken while the services are stopped
# (so main file + WAL belong together) and before the new version migrates it.
backup_portal_database() {
    local data_dir db backups previous name partial file entry
    local -a kept=()
    data_dir="$(runtime_env_value AUXINUX_DATA_DIR "$AUXINUX_DATA_DIR")"
    db="$(runtime_env_value AUXINUX_DB "${data_dir}/db/auxinux.sqlite")"
    [[ -f "$db" ]] || { info "No portal database yet; nothing to back up"; return 0; }

    backups="${data_dir}/db/backups"
    previous="$(sed -n 's/.*version=\([A-Za-z0-9._+~-]*\).*/\1/p' "${data_dir}/.install-completed" 2>/dev/null | head -1)"
    name="$(date +%Y%m%d-%H%M%S)-${previous:-unknown}"
    partial="${backups}/.partial"
    mkdir -p "$backups" && chmod 0700 "$backups" || return 1
    rm -rf -- "$partial"
    mkdir -m 0700 "$partial" || return 1
    for file in "$db" "${db}-wal"; do
        [[ -f "$file" ]] || continue
        if ! cp -- "$file" "$partial/" || ! chmod 0600 "$partial/${file##*/}" \
            || ! cmp -s -- "$file" "$partial/${file##*/}"; then
            rm -rf -- "$partial"
            return 1
        fi
    done
    sync "$partial"/* 2>/dev/null || true
    rm -rf -- "${backups:?}/${name}"
    mv -- "$partial" "${backups}/${name}" || return 1
    info "Database backed up: ${backups}/${name}"

    for entry in "$backups"/[0-9]*; do
        [[ -d "$entry" ]] && kept+=("$entry")
    done
    while (( ${#kept[@]} > RUNTIME_DB_BACKUPS_KEPT )); do
        rm -rf -- "${kept[0]}"
        kept=("${kept[@]:1}")
    done
    return 0
}

# The web maintenance terminal lives in the API service: stopping the API kills
# what runs there. Never do that to a dpkg in the middle of its work.
runtime_dpkg_busy() {
    local lock inode
    for lock in /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock; do
        inode="$(stat -c %i "$lock" 2>/dev/null)" || continue
        grep -Eq "POSIX +ADVISORY +WRITE +[0-9-]+ +[0-9a-f]+:[0-9a-f]+:${inode} " /proc/locks 2>/dev/null && return 0
    done
    return 1
}

wait_for_dpkg_idle() {
    local waited=0
    while runtime_dpkg_busy; do
        (( waited == 0 )) && info "Waiting for a running apt/dpkg to finish before restarting the services"
        (( waited >= 600 )) && error "apt/dpkg is still running after 10 minutes. The current version was left running; rerun once it is finished."
        sleep 3
        waited=$((waited + 3))
    done
}

stop_runtime_services() {
    local service
    RUNTIME_SERVICES_DOWN=1
    for service in auxinuxvirtual-api auxinuxvirtual-runner; do
        systemctl cat "${service}.service" >/dev/null 2>&1 || continue
        systemctl stop "$service" || warn "Unable to stop $service"
        if systemctl is-active --quiet "$service"; then
            warn "$service is still running"
            return 1
        fi
    done
}

start_runtime_services() {
    local i rc=0
    systemctl reset-failed auxinuxvirtual-runner auxinuxvirtual-api >/dev/null 2>&1 || true
    systemctl enable auxinuxvirtual-runner auxinuxvirtual-api >/dev/null 2>&1 || warn "Unable to enable the Virtua services at boot"
    systemctl restart auxinuxvirtual-runner || rc=1
    for i in $(seq 1 20); do
        [[ -S "$AUXINUX_RUNNER_SOCK" ]] && break
        sleep 1
    done
    [[ -S "$AUXINUX_RUNNER_SOCK" ]] || warn "Runner socket not detected: $AUXINUX_RUNNER_SOCK"
    systemctl restart auxinuxvirtual-api || rc=1
    RUNTIME_SERVICES_DOWN=0
    return "$rc"
}

# Any HTTP answer counts: the panel speaks HTTP or HTTPS on its port.
panel_answers() {
    local port scheme
    port="$(runtime_env_value AUXINUX_PORT "$AUXINUX_PORT")"
    for scheme in http https; do
        curl -ks --noproxy '*' --connect-timeout 2 --max-time 5 -o /dev/null "${scheme}://127.0.0.1:${port}/" && return 0
    done
    return 1
}

runtime_crash_looping() {
    local service restarts
    for service in auxinuxvirtual-runner auxinuxvirtual-api; do
        restarts="$(systemctl show -p NRestarts --value "$service" 2>/dev/null || true)"
        [[ "$restarts" =~ ^[0-9]+$ ]] && (( restarts >= 3 )) && return 0
    done
    return 1
}

# Succeeds once both services are up and the panel answers twice, 5 s apart.
runtime_is_healthy() {
    local waited=0 good=0
    while (( waited < RUNTIME_HEALTH_TIMEOUT )); do
        runtime_crash_looping && return 1
        if systemctl is-active --quiet auxinuxvirtual-runner \
            && systemctl is-active --quiet auxinuxvirtual-api \
            && panel_answers; then
            good=$((good + 1))
            (( good >= 2 )) && return 0
        else
            good=0
        fi
        sleep 5
        waited=$((waited + 5))
    done
    return 1
}

# Stop → back up → swap → start → verify, or back to the previous version.
deploy_runtime() {
    step "Switch to the new version"
    local answered_before=0
    [[ -d "$RUNTIME_STAGING_DIR/apps/api/dist" ]] || error "Nothing was built in ${RUNTIME_STAGING_DIR}"
    panel_answers && answered_before=1
    wait_for_dpkg_idle

    stop_runtime_services || error "The running version could not be stopped; it was left in place"
    # No room for a copy of the database means no room to migrate it either.
    backup_portal_database || error "The database could not be backed up (disk full?); the update was not applied"
    if ! swap_runtime_in; then
        rollback_runtime || true
        error "The new version could not be put in place; the previous one was restored"
    fi
    install_cli_binary
    start_runtime_services || true

    if runtime_is_healthy; then
        rm -rf -- "$RUNTIME_PREVIOUS_DIR" "$RUNTIME_STAGING_DIR"
        success "Running Virtua version: ${PROJECT_VERSION}"
        return 0
    fi

    journalctl -u auxinuxvirtual-api -u auxinuxvirtual-runner --no-pager -n 60 2>/dev/null || true
    # Services up but no answer on the expected port, exactly as before the
    # update (custom listener): not a reason to go back.
    if [[ "$answered_before" -eq 0 ]] && ! runtime_crash_looping \
        && systemctl is-active --quiet auxinuxvirtual-runner && systemctl is-active --quiet auxinuxvirtual-api; then
        warn "The services are running but the panel does not answer on its port, as before this run"
        rm -rf -- "$RUNTIME_PREVIOUS_DIR" "$RUNTIME_STAGING_DIR"
        return 0
    fi

    if [[ ! -d "$RUNTIME_PREVIOUS_DIR/apps/api/dist" ]]; then
        rm -rf -- "$RUNTIME_PREVIOUS_DIR"
        warn "The panel did not start and there is no previous version to go back to"
        write_progress failed "The panel did not start (journalctl -u auxinuxvirtual-api)"
        exit "$RUNTIME_EXIT_ROLLED_BACK"
    fi
    warn "Version ${PROJECT_VERSION} does not start correctly; going back to the previous version"
    stop_runtime_services || true
    rollback_runtime || warn "Some files could not be restored from ${RUNTIME_PREVIOUS_DIR}"
    start_runtime_services || true
    if runtime_is_healthy; then
        warn "The previous version is running again. The database was kept (copies: db/backups)."
    else
        warn "The previous version does not answer either: journalctl -u auxinuxvirtual-api"
    fi
    write_progress failed "Version ${PROJECT_VERSION} did not start; previous version restored"
    exit "$RUNTIME_EXIT_ROLLED_BACK"
}

# Called on every exit of install.sh: never leave the panel stopped or a mix of
# two versions behind.
runtime_exit_guard() {
    [[ "$RUNTIME_LOCK_HELD" == 1 ]] || return 0
    rm -rf -- "$RUNTIME_STAGING_DIR" 2>/dev/null || true
    if [[ -f "$RUNTIME_SWAP_MARKER" ]]; then
        rollback_runtime || true
    fi
    if [[ "$RUNTIME_SERVICES_DOWN" == 1 ]]; then
        warn "Starting the Virtua services again"
        start_runtime_services || true
    fi
    return 0
}
