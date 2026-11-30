#!/usr/bin/env bash
set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

ensure_state_dirs
ensure_local_secrets
load_local_secrets
rm -f "${DELIVERY_SOURCE_EXECUTOR_SOCKET}"

operator_repo="$(repo_path operator-orchestration-service)"
agent_source_identity_contract="${operator_repo}/contracts/delivery-art-work-session/agent-source-identity.json"
source_repository_environment=()
if [[ "${DEVINT_COMPOSITION_ID:-}" == "${REFINEMENT_CATALOG_COMPOSITION_ID}" ]]; then
  # Reuse the existing Console composition's record cache and acceptance pin.
  # Standalone ART/engineering keeps the original fixed-set source lane.
  platform_repo="$(repo_path platform-engineering)"
  source_repository_configuration="$(python3 - "${platform_repo}/products/governance-operations-console/complete-runtime-policy.yaml" <<'PY'
import os
from pathlib import Path
import stat
import sys

import yaml

policy = yaml.safe_load(Path(sys.argv[1]).read_text())
root = Path(policy["runtime_state_root"])
if not root.is_absolute() or policy.get("record_authority", {}).get("enabled") is not True:
    raise SystemExit("refused: composed source admission requires its existing Platform canonical record authority")


def require_private(path, expected_type):
    item = path.lstat()
    if not expected_type(item.st_mode) or item.st_uid != os.geteuid() or item.st_mode & 0o077:
        raise SystemExit("refused: project snapshot binding requires installation-private owner storage")


print(root / "record-authority" / "workspace-governance")
print("true" if policy.get("instance_records", {}).get("enabled") is True else "false")

# Platform materializes the accepted source and project admission before
# launching the composition. Reuse its fixed snapshot volume in the host
# source executor, which does not inherit the Broker pod's environment.
private = root / "private"
resolved_path = private / "provider-policy.yaml"
try:
    require_private(root, stat.S_ISDIR)
    require_private(private, stat.S_ISDIR)
    require_private(resolved_path, stat.S_ISREG)
except FileNotFoundError:
    sys.exit(0)

resolved = yaml.safe_load(resolved_path.read_text())
project = resolved.get("project_runtime") or {}
if project.get("enabled") is True:
    security = resolved.get("security", {})
    if (
        resolved.get("runtime_state_root") != str(root)
        or security.get("status") != "accepted"
        or not security.get("decision_digest")
        or project.get("security_decision_digest") != security["decision_digest"]
        or not project.get("reviewed_admissions")
    ):
        raise SystemExit("refused: the project snapshot binding requires current Platform admission")
    project_root = root / "project-runtime"
    snapshots = project_root / "snapshots"
    for directory in (project_root, snapshots):
        directory.mkdir(mode=0o700, exist_ok=True)
        require_private(directory, stat.S_ISDIR)
    print(snapshots)
PY
)"
  mapfile -t source_repository_paths <<< "${source_repository_configuration}"
  source_repository_environment=(
    OOS_RECORD_AUTHORITY_FRESHNESS_REQUIRED=true
    "OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT=${source_repository_paths[0]}"
    "OOS_INSTANCE_RECORDS_ENABLED=${source_repository_paths[1]}"
    "OOS_PROJECT_RUNTIME_SNAPSHOT_ROOT=${source_repository_paths[2]:-}"
  )
fi
exec env \
  OOS_DELIVERY_SOURCE_EXECUTOR_ID="${DELIVERY_SOURCE_EXECUTOR_ID}" \
  OOS_DELIVERY_SOURCE_EXECUTOR_SECRET="${DELIVERY_SOURCE_EXECUTOR_SECRET}" \
  OOS_DELIVERY_SOURCE_EXECUTOR_SOCKET_PATH="${DELIVERY_SOURCE_EXECUTOR_SOCKET}" \
  OOS_DELIVERY_SOURCE_EXECUTOR_RESULT_STORE_ROOT="${DELIVERY_SOURCE_EXECUTOR_RESULT_STORE}" \
  OOS_DELIVERY_SOURCE_EXECUTOR_WORKSPACE_ROOT="${WORKSPACE_ROOT}" \
  OOS_ART_WORK_STATE_ROOT="${DELIVERY_WORK_SESSION_STATE}" \
  OOS_AGENT_SOURCE_IDENTITY_ENABLED=true \
  OOS_AGENT_SOURCE_IDENTITY_ROOT="${AGENT_SOURCE_IDENTITY_ROOT}" \
  OOS_AGENT_SOURCE_IDENTITY_CONTRACT_PATH="${agent_source_identity_contract}" \
  "${source_repository_environment[@]}" \
  node "${operator_repo}/src/delivery-art/source-executor-server.js"
