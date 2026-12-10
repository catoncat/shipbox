#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${HOST:-}" ]]; then
  echo "Usage: HOST=user@your-server [APP_DIR=/opt/shipbox-inbox] [SERVICE_NAME=shipbox-inbox] [HEALTH_URL=http://127.0.0.1:4190/health] $0" >&2
  exit 1
fi

APP_DIR="${APP_DIR:-/opt/shipbox-inbox}"
SERVICE_NAME="${SERVICE_NAME:-shipbox-inbox}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4190/health}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
BUILD_WIDGET="${BUILD_WIDGET:-1}"
SSH_OPTS="${SSH_OPTS:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RELEASE_ID="$(date -u +%Y%m%d%H%M%S)-$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo 'local')"
STAGE_TAR="$(mktemp "${TMPDIR:-/tmp}/shipbox-release-${RELEASE_ID}.XXXXXX.tar.gz")"

cleanup() {
  rm -f "${STAGE_TAR}"
}
trap cleanup EXIT

if [[ "${BUILD_WIDGET}" == "1" && -f "${REPO_ROOT}/packages/widget/build.ts" ]]; then
  echo "[deploy] building widget bundle..."
  (cd "${REPO_ROOT}" && bun run build:widget)
fi

INCLUDE_PATHS=(
  "package.json"
  "tsconfig.json"
  "packages/core/package.json"
  "packages/core/src"
  "packages/server/package.json"
  "packages/server/src"
  "deploy"
)

if [[ -f "${REPO_ROOT}/bun.lock" ]]; then
  INCLUDE_PATHS+=("bun.lock")
fi
if [[ -f "${REPO_ROOT}/packages/cli/package.json" ]]; then
  INCLUDE_PATHS+=("packages/cli/package.json")
fi
if [[ -f "${REPO_ROOT}/packages/daemon/package.json" ]]; then
  INCLUDE_PATHS+=("packages/daemon/package.json")
fi
if [[ -f "${REPO_ROOT}/integrations/metrix-bar/package.json" ]]; then
  INCLUDE_PATHS+=("integrations/metrix-bar/package.json")
fi
if [[ -f "${REPO_ROOT}/packages/widget/package.json" ]]; then
  INCLUDE_PATHS+=("packages/widget/package.json")
fi
if [[ -d "${REPO_ROOT}/packages/widget/dist" ]]; then
  INCLUDE_PATHS+=("packages/widget/dist")
fi

echo "[deploy] packaging release ${RELEASE_ID}..."
COPYFILE_DISABLE=1 tar -czf "${STAGE_TAR}" -C "${REPO_ROOT}" \
  --exclude='node_modules' \
  --exclude='.DS_Store' \
  --exclude='*.db' \
  --exclude='*.db-wal' \
  --exclude='*.db-shm' \
  "${INCLUDE_PATHS[@]}"

SSH_ARGS=()
if [[ -n "${SSH_OPTS}" ]]; then
  read -r -a SSH_ARGS <<< "${SSH_OPTS}"
fi

echo "[deploy] uploading to ${HOST}:${APP_DIR}/releases/${RELEASE_ID}..."
ssh ${SSH_ARGS[@]+"${SSH_ARGS[@]}"} "${HOST}" "mkdir -p '${APP_DIR}/releases/${RELEASE_ID}'"
ssh ${SSH_ARGS[@]+"${SSH_ARGS[@]}"} "${HOST}" "tar -xzf - -C '${APP_DIR}/releases/${RELEASE_ID}'" < "${STAGE_TAR}"

echo "[deploy] activating release and running health probe..."
ssh ${SSH_ARGS[@]+"${SSH_ARGS[@]}"} "${HOST}" \
  "APP_DIR='${APP_DIR}' RELEASE_ID='${RELEASE_ID}' SERVICE_NAME='${SERVICE_NAME}' HEALTH_URL='${HEALTH_URL}' KEEP_RELEASES='${KEEP_RELEASES}' bash -s" <<'REMOTE_EOF'
set -euo pipefail

export PATH="/usr/local/bin:${HOME}/.bun/bin:${PATH}"
if ! command -v bun >/dev/null 2>&1; then
  echo "[remote] bun not found in PATH" >&2
  exit 1
fi

RELEASE_DIR="${APP_DIR}/releases/${RELEASE_ID}"
CURRENT_LINK="${APP_DIR}/current"
PREV_TARGET="$(readlink -f "${CURRENT_LINK}" 2>/dev/null || true)"

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

cd "${RELEASE_DIR}"
bun install --frozen-lockfile --production || bun install --production
chmod -R a+rX "${RELEASE_DIR}"

switch_symlink() {
  local target="$1"
  local tmp_link="${APP_DIR}/.current.next.$$"
  ln -sfn "${target}" "${tmp_link}"
  mv -Tf "${tmp_link}" "${CURRENT_LINK}"
}

rollback() {
  echo "[remote] health check failed; attempting automatic rollback..." >&2
  if [[ -n "${PREV_TARGET}" && -d "${PREV_TARGET}" && "${PREV_TARGET}" != "${RELEASE_DIR}" ]]; then
    switch_symlink "${PREV_TARGET}"
    run_root systemctl restart "${SERVICE_NAME}" || true
    echo "[remote] rolled back ${CURRENT_LINK} -> ${PREV_TARGET}" >&2
  else
    echo "[remote] no previous release available to roll back to" >&2
  fi
  run_root journalctl -u "${SERVICE_NAME}" -n 40 --no-pager >&2 || true
  exit 1
}

switch_symlink "${RELEASE_DIR}"
run_root systemctl restart "${SERVICE_NAME}"

HEALTHY=0
for attempt in $(seq 1 15); do
  BODY="$(curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null || true)"
  if [[ "${BODY}" == *'"ok":true'* ]]; then
    echo "[remote] health probe passed on attempt ${attempt}: ${BODY}"
    HEALTHY=1
    break
  fi
  sleep 1
done

if [[ "${HEALTHY}" != "1" ]]; then
  rollback
fi

if [[ "${KEEP_RELEASES}" =~ ^[0-9]+$ ]] && (( KEEP_RELEASES >= 1 )); then
  mapfile -t OLD_RELEASES < <(ls -1dt "${APP_DIR}/releases/"* 2>/dev/null | tail -n +$((KEEP_RELEASES + 1)) || true)
  for old in "${OLD_RELEASES[@]}"; do
    if [[ "${old}" != "${RELEASE_DIR}" ]]; then
      rm -rf "${old}"
    fi
  done
fi

echo "[remote] deployed ${RELEASE_ID} successfully"
REMOTE_EOF
