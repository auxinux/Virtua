#!/usr/bin/env bash
# =============================================================================
#  Publish / refresh the AuxiNux Virtua APT packages into your existing repo:
#      https://dep.auxinux.ca/VIRTUA   (suite: virtua, component: main)
#
#  This lives ALONGSIDE your kernel suite in the SAME repository root and is
#  signed with the SAME GPG key, so clients trust ONE key for everything:
#
#      VIRTUA/
#        dists/kernel/…                    <- kernel suite published separately
#        dists/virtua/Release InRelease Release.gpg
#        dists/virtua/main/binary-amd64/Packages[.gz]
#        pool/main/auxinux-virtua_<ver>_amd64.deb
#        virtua-archive-keyring.{asc,gpg}   <- SAME signing key as KERNEL
#        virtua.sources                    <- deb822 client file (key inlined)
#
#  Usage:
#    ./publish-repo.sh [extra/*.deb ...]                 # uses repo@auxinux.ca
#    GPG_KEY_ID=<id-or-email> ./publish-repo.sh
#
#  Env (optional):
#    GPG_KEY_ID   signing key (default: repo@auxinux.ca — same as the kernel)
#    REPO_DIR     output dir   (default: packaging/deb/repo/VIRTUA)
#    SUITE        suite        (default: virtua)
#    COMPONENT    component    (default: main)
#    ARCH         architecture (default: amd64)
#    BASE_URI     public URL   (default: https://dep.auxinux.ca/VIRTUA)
#    ORIGIN/LABEL Release meta  (default: AuxiNux / VIRTUA)
#    FORCE_INDEX  1 = allow --deploy to drop a published package or to go back
#                 to an older version of it (default: 0, refused)
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${SCRIPT_DIR}/out"
REPO_DIR="${REPO_DIR:-${SCRIPT_DIR}/repo/VIRTUA}"
SUITE="${SUITE:-virtua}"
COMPONENT="${COMPONENT:-main}"
ARCH="${ARCH:-amd64}"
BASE_URI="${BASE_URI:-https://dep.auxinux.ca/VIRTUA}"
ORIGIN="${ORIGIN:-AuxiNux}"
LABEL="${LABEL:-VIRTUA}"
# Same signing key as the kernel repo so clients need only ONE key.
GPG_KEY_ID="${GPG_KEY_ID:-repo@auxinux.ca}"
KEYRING_NAME="${KEYRING_NAME:-virtua-archive-keyring.gpg}"
KEYRING_ASC="${KEYRING_ASC:-virtua-archive-keyring.asc}"
# Optional direct deploy into the live web root (run with --deploy). Only the
# 'virtua' suite + pool + public keyring are pushed; the kernel suite/pool are
# never touched here because they are managed by the kernel builder.
DEPLOY="${DEPLOY:-0}"
DEPLOY_DIR="${DEPLOY_DIR:-/var/www/dep.auxinux.ca/VIRTUA}"

C='\033[0;36m'; G='\033[0;32m'; R='\033[0;31m'; N='\033[0m'
info(){ echo -e "${C}[INFO]${N} $*"; }
ok(){ echo -e "${G}[OK]${N} $*"; }
die(){ echo -e "${R}[ERR]${N} $*"; exit 1; }

# A truncated .deb still has a readable control file: read it to the end. An
# auxinux-virtua package built from an incomplete tree would break every node.
check_deb() {
  local deb="$1" listing file
  listing="$(dpkg-deb --contents "$deb" 2>/dev/null)" || die "Damaged or incomplete package: ${deb}"
  [[ "$(dpkg-deb -f "$deb" Package)" == "auxinux-virtua" ]] || return 0
  for file in INSTALL/install.sh packaging/deb/run-setup.sh apps/api/src/server.ts apps/runner/package.json package-lock.json; do
    grep -qF "./opt/auxinux-virtua/${file}" <<<"$listing" || die "${deb}: ${file} is missing; refusing to publish it"
  done
}

# Both signatures must verify with the exported key, the one clients have.
verify_signatures() {
  local dist="$1" keyring="$2"
  local -a verify=(gpgv --keyring "$keyring")
  command -v gpgv >/dev/null 2>&1 || verify=(gpg --batch --no-default-keyring --keyring "$keyring" --verify)
  "${verify[@]}" "${dist}/InRelease" >/dev/null 2>&1 || die "InRelease does not verify with ${keyring}"
  "${verify[@]}" "${dist}/Release.gpg" "${dist}/Release" >/dev/null 2>&1 || die "Release.gpg does not verify with ${keyring}"
}

# "name:arch version" of every package in a Packages file.
index_versions() {
  awk '/^Package:/ { p = $2 } /^Version:/ { v = $2 } /^Architecture:/ { a = $2 }
    /^$/ { if (p) print p ":" a, v; p = "" } END { if (p) print p ":" a, v }' "$1"
}

# The index is built from the LOCAL pool: from a fresh checkout or a new depot
# kit it would silently drop every package published from elsewhere.
check_against_live_index() {
  local new_index="$1" live_index="$2" name version new_version
  [[ -f "$live_index" && "${FORCE_INDEX:-0}" != "1" ]] || return 0
  while read -r name version; do
    new_version="$(index_versions "$new_index" | awk -v n="$name" '$1 == n { print $2 }')"
    [[ -n "$new_version" ]] || die "${name} ${version} is published but not in the new index. Put its .deb in ${OUT_DIR}, or set FORCE_INDEX=1 to withdraw it."
    dpkg --compare-versions "$new_version" ge "$version" || die "${name}: ${version} is published, the new index only has ${new_version}. Set FORCE_INDEX=1 to go back."
  done < <(index_versions "$live_index")
}

# Every package the index names must be there, complete, before clients see it.
verify_pool() {
  local index="$1" root="$2"
  awk '/^Filename:/ { f = $2 } /^SHA256:/ { h = $2 }
    /^$/ { if (f) print h "  " f; f = "" } END { if (f) print h "  " f }' "$index" \
    | (cd "$root" && sha256sum --check --quiet --strict -) || die "The pool in ${root} does not match the new index; the published index was not changed."
}

# Replace a published suite in one step: with a file-by-file copy, a client (or
# an interrupted upload) gets an InRelease that does not match Packages.
switch_suite() {
  local new="$1" live="$2"
  local -a run=()
  [[ -z "${3:-}" ]] || run=("$3")
  if [[ -d "$live" ]] && "${run[@]}" mv --exchange -T "$new" "$live" 2>/dev/null; then
    "${run[@]}" rm -rf -- "$new"
    return 0
  fi
  # coreutils before 9.5 or a file system without exchange: two renames.
  "${run[@]}" rm -rf -- "${new}.old"
  [[ ! -d "$live" ]] || "${run[@]}" mv -T "$live" "${new}.old"
  if ! "${run[@]}" mv -T "$new" "$live"; then
    [[ ! -d "${new}.old" ]] || "${run[@]}" mv -T "${new}.old" "$live"
    die "Could not put the new index in place; the previous one is still published."
  fi
  "${run[@]}" rm -rf -- "${new}.old"
}

run_native() {
  command -v apt-ftparchive >/dev/null 2>&1 || die "apt-ftparchive missing (apt-utils). Use Docker mode."
  command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb missing (dpkg)."
  command -v dpkg >/dev/null 2>&1 || die "dpkg missing."
  command -v gpg >/dev/null 2>&1 || die "gpg missing."
  [[ -n "${GPG_KEY_ID:-}" ]] || die "Set GPG_KEY_ID to your signing key id/email."

  local pooldir="pool/${COMPONENT}"
  local bindir="dists/${SUITE}/${COMPONENT}/binary-${ARCH}"
  mkdir -p "${REPO_DIR}/${pooldir}" "${REPO_DIR}/${bindir}"

  info "Collecting .deb packages into ${pooldir}"
  shopt -s nullglob
  local debs=( "${OUT_DIR}"/*.deb "$@" )
  [[ ${#debs[@]} -gt 0 ]] || die "No .deb found in ${OUT_DIR} (run build-deb.sh first)."
  for d in "${debs[@]}"; do
    [[ -f "$d" ]] || die "Package not found: $d"
    check_deb "$d"
  done
  cp -f "${debs[@]}" "${REPO_DIR}/${pooldir}/"

  cd "${REPO_DIR}"

  # Keep historical .deb files in the shared pool, but advertise only the newest
  # Debian version of each package/architecture in the Virtua suite. This avoids
  # rebuilding the index from every old application release while leaving the
  # kernel suite and rollback artifacts untouched.
  local index_root pkg version deb_arch key
  index_root="$(mktemp -d)"
  mkdir -p "${index_root}/${pooldir}"
  declare -A latest_version=()
  declare -A latest_deb=()
  while IFS= read -r -d '' d; do
    pkg="$(dpkg-deb -f "$d" Package)"
    version="$(dpkg-deb -f "$d" Version)"
    deb_arch="$(dpkg-deb -f "$d" Architecture)"
    [[ "$deb_arch" == "$ARCH" || "$deb_arch" == "all" ]] || continue
    key="${pkg}:${deb_arch}"
    if [[ -z "${latest_version[$key]+x}" ]] || dpkg --compare-versions "$version" gt "${latest_version[$key]}"; then
      latest_version[$key]="$version"
      latest_deb[$key]="$d"
    fi
  done < <(find "${pooldir}" -maxdepth 1 -type f -name '*.deb' -print0)
  [[ ${#latest_deb[@]} -gt 0 ]] || die "No indexable ${ARCH}/all package found in ${pooldir}."
  for key in "${!latest_deb[@]}"; do
    check_deb "${latest_deb[$key]}"
    ln -s "${REPO_DIR}/${latest_deb[$key]}" "${index_root}/${pooldir}/$(basename "${latest_deb[$key]}")"
  done

  info "Generating Packages with the newest version of each package (Filename → ${pooldir}/…)"
  (cd "${index_root}" && apt-ftparchive packages "${pooldir}") > "${bindir}/Packages"
  rm -rf "${index_root}"
  gzip -9kf "${bindir}/Packages"

  info "Generating dists/${SUITE}/Release"
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="${ORIGIN}" \
    -o APT::FTPArchive::Release::Label="${LABEL}" \
    -o APT::FTPArchive::Release::Suite="${SUITE}" \
    -o APT::FTPArchive::Release::Codename="${SUITE}" \
    -o APT::FTPArchive::Release::Components="${COMPONENT}" \
    -o APT::FTPArchive::Release::Architectures="${ARCH}" \
    release "dists/${SUITE}" > "dists/${SUITE}/Release"

  info "Signing Release (key: ${GPG_KEY_ID})"
  rm -f "dists/${SUITE}/Release.gpg" "dists/${SUITE}/InRelease"
  gpg --batch --yes --default-key "${GPG_KEY_ID}" -abs  -o "dists/${SUITE}/Release.gpg" "dists/${SUITE}/Release"
  gpg --batch --yes --default-key "${GPG_KEY_ID}" --clearsign -o "dists/${SUITE}/InRelease" "dists/${SUITE}/Release"

  info "Exporting public key (${KEYRING_ASC}, ${KEYRING_NAME}) + deb822 .sources"
  gpg --armor --export "${GPG_KEY_ID}" > "${KEYRING_ASC}"
  gpg --export "${GPG_KEY_ID}" > "${KEYRING_NAME}"

  verify_signatures "dists/${SUITE}" "./${KEYRING_NAME}"

  # Modern deb822 client file with the (same-as-kernel) key INLINED.
  # Armored key is indented one space; blank lines become " .".
  {
    echo "Types: deb"
    echo "URIs: ${BASE_URI}"
    echo "Suites: ${SUITE}"
    echo "Components: ${COMPONENT}"
    echo "Architectures: ${ARCH}"
    echo "Signed-By:"
    gpg --armor --export "${GPG_KEY_ID}" | sed -e 's/^$/./' -e 's/^/ /'
  } > virtua.sources

  ok "Repository ready: ${REPO_DIR}"

  if [[ "${DEPLOY}" == "1" ]]; then
    [[ -d "${DEPLOY_DIR}" ]] || die "DEPLOY_DIR not found: ${DEPLOY_DIR} (set DEPLOY_DIR=…)"
    local SUDO=""
    [[ -w "${DEPLOY_DIR}" ]] || SUDO="sudo"
    local live="${DEPLOY_DIR}/dists/${SUITE}" incoming="${DEPLOY_DIR}/dists/.${SUITE}.new"
    check_against_live_index "${bindir}/Packages" "${live}/${COMPONENT}/binary-${ARCH}/Packages"
    info "Deploying to ${DEPLOY_DIR} (suite '${SUITE}' + public keyring; kernel suite untouched)"
    ${SUDO} mkdir -p "${DEPLOY_DIR}/dists" "${DEPLOY_DIR}/${pooldir}"
    # Packages first, index last: the index must never name a file that is not
    # there yet. Pool: ADDITIVE (no --delete) so kernel/template debs are kept.
    ${SUDO} rsync -av "${pooldir}/" "${DEPLOY_DIR}/${pooldir}/"
    verify_pool "${bindir}/Packages" "${DEPLOY_DIR}"
    # Shared public keyring used by both /VIRTUA and /KERNEL helper scripts.
    ${SUDO} rsync -av "${KEYRING_ASC}" "${KEYRING_NAME}" "${DEPLOY_DIR}/"
    # Client sources file.
    ${SUDO} rsync -av "virtua.sources" "${DEPLOY_DIR}/"
    # Suite metadata: copied aside, checked, then switched in one step.
    ${SUDO} rm -rf -- "${incoming}"
    ${SUDO} rsync -av "dists/${SUITE}/" "${incoming}/"
    verify_signatures "${incoming}" "${DEPLOY_DIR}/${KEYRING_NAME}"
    switch_suite "${incoming}" "${live}" "${SUDO}"
    ok "Deployed → live at ${BASE_URI}/dists/${SUITE}/InRelease"
    echo ""
    echo "── Verify ──────────────────────────────────────────────────"
    echo "  curl -fsI ${BASE_URI}/dists/${SUITE}/InRelease"
    echo "  curl -fsI ${BASE_URI}/dists/kernel/InRelease   # kernel still there"
    echo ""
    echo "── Client ──────────────────────────────────────────────────"
    echo "  sudo curl -fsSL ${BASE_URI}/virtua.sources -o /etc/apt/sources.list.d/virtua.sources"
    echo "  sudo apt update && sudo apt install auxinux-virtua"
    return 0
  fi

  echo ""
  echo "── Deploy ──────────────────────────────────────────────────"
  echo "  Re-run with --deploy to push straight into ${DEPLOY_DIR}"
  echo "  (override path with DEPLOY_DIR=…)"
  echo ""
  echo "── Manual upload (SAFE — never deletes your 'kernel' suite) ─"
  echo "  REMOTE=user@dep.auxinux.ca:/var/www/dep.auxinux.ca/VIRTUA"
  echo "  # 1. pool + keyring + sources, ADDITIVE (no --delete → kernel debs kept):"
  echo "  rsync -av '${REPO_DIR}/${pooldir}/'        \"\$REMOTE/${pooldir}/\""
  echo "  rsync -av '${REPO_DIR}/${KEYRING_ASC}' '${REPO_DIR}/${KEYRING_NAME}' '${REPO_DIR}/virtua.sources' \"\$REMOTE/\""
  echo "  # 2. the index LAST, once the packages it names are there"
  echo "  #    (the app's own suite dir may use --delete, only its own files):"
  echo "  rsync -av --delete --delay-updates '${REPO_DIR}/dists/${SUITE}/' \"\$REMOTE/dists/${SUITE}/\""
  echo ""
  echo "── Client setup (deb822, ONE file, same key as the kernel) ──"
  echo "  sudo curl -fsSL ${BASE_URI}/virtua.sources \\"
  echo "    -o /etc/apt/sources.list.d/virtua.sources"
  echo "  sudo apt update && sudo apt install auxinux-virtua"
  echo ""
  echo "  # One-line style (same key as kernel):"
  echo "  deb [signed-by=/usr/share/keyrings/${KEYRING_NAME}] ${BASE_URI} ${SUITE} ${COMPONENT}"
  echo ""
  echo "── Updates ─────────────────────────────────────────────────"
  echo "  sudo apt update && sudo apt upgrade   # new auxinux-virtua → install.sh -update"
}

# ── Parse flags (strip them from the extra-.deb list) ───────────────────────
_args=()
for a in "$@"; do
  case "$a" in
    --deploy) DEPLOY=1 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^#\{1,\} \{0,1\}//'; exit 0 ;;
    *) _args+=("$a") ;;
  esac
done
set -- ${_args[@]+"${_args[@]}"}

if command -v apt-ftparchive >/dev/null 2>&1 && command -v gpg >/dev/null 2>&1; then
  run_native "$@"
else
  command -v docker >/dev/null 2>&1 || die "Need apt-ftparchive+gpg (Debian) or Docker."
  [[ "${DEPLOY}" == "1" ]] && info "Note: --deploy is ignored in Docker mode (build on the repo server to deploy)."
  info "Running in Docker (apt-utils + gpg)…"
  docker run --rm \
    -e GPG_KEY_ID="${GPG_KEY_ID}" -e REPO_DIR=/work/repo/VIRTUA -e DEPLOY=0 \
    -e SUITE="${SUITE}" -e COMPONENT="${COMPONENT}" -e ARCH="${ARCH}" \
    -e BASE_URI="${BASE_URI}" -e ORIGIN="${ORIGIN}" -e LABEL="${LABEL}" \
    -e KEYRING_NAME="${KEYRING_NAME}" \
    -v "${SCRIPT_DIR}:/work" \
    -v "${GNUPGHOME:-$HOME/.gnupg}:/root/.gnupg" \
    debian:trixie-slim \
    bash -c "apt-get update -qq && apt-get install -y -qq apt-utils gnupg gzip >/dev/null 2>&1; cd /work && bash publish-repo.sh"
fi
