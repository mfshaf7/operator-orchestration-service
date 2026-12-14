#!/usr/bin/env bash
set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

need_cmd k3s
need_cmd timeout
ensure_state_dirs
rm -f "${DELIVERY_ART_VIEW_SYNC_READY_FILE}"

clear_readiness() {
  rm -f "${DELIVERY_ART_VIEW_SYNC_READY_FILE}"
}

record_readiness() {
  local timestamp="$1"
  local temporary_file="${DELIVERY_ART_VIEW_SYNC_READY_FILE}.tmp.$$"

  printf 'pid=%s\nlast_success_at=%s\n' "$$" "${timestamp}" >"${temporary_file}"
  mv "${temporary_file}" "${DELIVERY_ART_VIEW_SYNC_READY_FILE}"
}

# A restart always runs the full path. Never infer health from a saved file.
verified=""
last_full=0
platform_repo="$(repo_path platform-engineering)"

view_snapshot() {
  local digest
  digest="$(KUBECTL="${DEVINT_KUBECTL:-k3s kubectl}" \
    OPENPROJECT_NAMESPACE="${NAMESPACE}" \
    OPENPROJECT_DEPLOYMENT="$(openproject_web_deployment)" \
    OPENPROJECT_DELIVERY_PI_NAMES="${OPENPROJECT_DELIVERY_PI_NAMES:-}" \
    timeout 20s python3 "${platform_repo}/products/openproject/scripts/openproject_platform_admin_adapter.py" \
      --operation sync-delivery-art-views --fingerprint)" || return 1
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || return 1
  local output
  output="$(sha256sum "$OPENPROJECT_DELIVERY_ART_VIEWS_JSON")" || return 1
  printf '%s:%s' "$digest" "$output"
}

reconcile_once() {
  local before after
  before="$(view_snapshot)" || before=""
  if [[ -n "$before" && "$before" == "$verified" && -s "$OPENPROJECT_DELIVERY_ART_VIEWS_JSON" ]] &&
     (( SECONDS - last_full < 1800 )); then
    record_readiness "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    return
  fi
  verified=""
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Reconciling delivery-art roadmap projection"
  if bash "${PROFILE_ROOT}/scripts/reconcile_delivery_art_views.sh"; then
    # Never bless a concurrent edit, even if it was our own repair.
    after="$(view_snapshot)" || after=""
    if [[ -n "$before" && "$before" == "$after" ]]; then
      verified="$after"
    fi
    last_full=$SECONDS
    record_readiness "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Reconcile succeeded"
  else
    local status=$?
    clear_readiness
    echo "Reconcile failed with exit status ${status}" >&2
  fi
}

trap clear_readiness EXIT
trap 'exit 0' INT TERM

while true; do
  reconcile_once
  sleep "${DELIVERY_ART_VIEW_SYNC_INTERVAL_SECONDS}" &
  wait $!
done
