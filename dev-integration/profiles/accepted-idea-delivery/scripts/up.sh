#!/usr/bin/env bash
set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

need_cmd helm
need_cmd k3s
need_cmd python3
need_cmd sha256sum
need_cmd timeout
need_cmd node
validate_work_design_composition_context
validate_refinement_catalog_composition_context
validate_agent_console_composition_context

wgcf_implementation_ref=""
if [[ "${OOS_WORKSPACE_INTAKE_ENABLED:-false}" == "true" &&
  "${OOS_WORKSPACE_INVENTORY_ENABLED:-false}" == "true" ]]; then
  wgcf_implementation_ref="$(repo_state_value workspace-governance-control-fabric head_sha)"
  if [[ ! "${wgcf_implementation_ref}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "refused: the selected WGCF source is not bound to an exact Git commit." >&2
    exit 2
  fi
fi

# Validate before any Helm/Kubernetes mutation. The mounted path is fixed; the
# host-side bundle is checked with the same role-aware runtime validator.
orchestration_worker_replicas="$(
  OOS_TEMPORAL_ADDRESS="${OOS_TEMPORAL_ADDRESS:-${TEMPORAL_ADDRESS}}" \
  OOS_TEMPORAL_NAMESPACE="${OOS_TEMPORAL_NAMESPACE:-${TEMPORAL_WORKFLOW_NAMESPACE}}" \
  node "${PROFILE_ROOT}/scripts/orchestration_settings.mjs" "${ORCHESTRATION_ACTIVATION_ROOT}"
)"

ensure_state_dirs
ensure_local_secrets
load_local_secrets
validate_local_caller_auth_secrets
platform_repo="$(repo_path platform-engineering)"
chart="$HELM_STATE_DIR/cache/openproject-13.4.4.tgz"
chart_sha=770be279a6fc8d34a46ab9a6b0dbb2709356070cc44e8c39bf0bdb1217dee5b8
valid_chart() {
  [[ -f "$1" && ! -L "$1" ]] && [[ "$(sha256sum "$1" | cut -d' ' -f1)" == "$chart_sha" ]]
}
if ! valid_chart "$chart"; then
  download="$(mktemp -d "$HELM_STATE_DIR/download.XXXXXXXX")"
  trap 'rm -rf "$download"' EXIT
  helm_cmd pull openproject --repo https://charts.openproject.org --version 13.4.4 --destination "$download"
  valid_chart "$download/openproject-13.4.4.tgz" || { echo "OpenProject chart integrity check failed" >&2; exit 1; }
  mv -fT "$download/openproject-13.4.4.tgz" "$chart"
  rmdir "$download"
  trap - EXIT
fi

kubectl_cmd get namespace "${NAMESPACE}" >/dev/null 2>&1 || kubectl_cmd create namespace "${NAMESPACE}"
trap 'remove_agent_console_binding; remove_work_design_binding; remove_refinement_catalog_bindings' ERR
reconcile_work_design_binding
reconcile_refinement_catalog_bindings "${platform_repo}"
reconcile_agent_console_binding
kubectl_cmd -n "${NAMESPACE}" create secret generic "${OPENPROJECT_ADMIN_SECRET}" \
  --from-literal=password="${OPENPROJECT_ADMIN_PASSWORD}" \
  --dry-run=client -o yaml | kubectl_cmd apply -f -

cat >"${RENDERED_DIR}/openproject-values.yaml" <<EOF
develop: true
ingress:
  enabled: false
service:
  type: NodePort
  ports:
    http:
      containerPort: 8080
      port: 8080
      nodePort: ${OPENPROJECT_NODE_PORT}
      protocol: TCP
openproject:
  https: false
  hsts: false
  host: $(openproject_operator_host)
  admin_user:
    name: Dev Integration Admin
    mail: devint-openproject-admin@local.invalid
    password_reset: "false"
    secret: ${OPENPROJECT_ADMIN_SECRET}
    secretKeys:
      password: password
  realtime_collaboration:
    enabled: false
environment:
  OPENPROJECT_WEB__WORKERS: "1"
  OPENPROJECT_DISABLE__YJIT: "true"
workers:
  default:
    maxThreads: 10
persistence:
  enabled: true
  accessModes:
    - ReadWriteOnce
  size: ${OPENPROJECT_DATA_VOLUME_SIZE}
postgresql:
  bundled: true
  primary:
    persistence:
      enabled: true
      size: ${OPENPROJECT_POSTGRES_VOLUME_SIZE}
memcached:
  bundled: true
EOF

if is_refinement_catalog_composition; then
  catalog_version="$(kubectl_cmd -n "$NAMESPACE" get secret "$CATALOG_CONTROL_SECRET_NAME" -o jsonpath='{.metadata.resourceVersion}')"
  [[ -n "$catalog_version" ]]
  catalog_source_digest="$(
    cat \
      "${platform_repo}/products/openproject/catalog-control/additional_environment.rb" \
      "${platform_repo}/products/openproject/catalog-control/openproject_delivery_catalog_control.rb" \
      "${platform_repo}/products/openproject/catalog-control/catalog-control-contract.json" |
      sha256sum | cut -d' ' -f1
  )"
  cat >>"${RENDERED_DIR}/openproject-values.yaml" <<EOF
podAnnotations:
  governance.workspace/catalog-control-version: "${catalog_version}"
  governance.workspace/catalog-control-source-digest: "${catalog_source_digest}"
extraEnvVars:
  - name: OPENPROJECT_CATALOG_CONTROL_EXTENSION_PATH
    value: "${CATALOG_CONTROL_MOUNT_PATH}/openproject_delivery_catalog_control.rb"
  - name: OPENPROJECT_CATALOG_CONTROL_CONTRACT_PATH
    value: "${CATALOG_CONTROL_MOUNT_PATH}/catalog-control-contract.json"
  - name: ${CATALOG_CONTROL_SHARED_SECRET_KEY}
    valueFrom:
      secretKeyRef:
        name: ${CATALOG_CONTROL_SECRET_NAME}
        key: ${CATALOG_CONTROL_SHARED_SECRET_KEY}
extraVolumes:
  - name: catalog-control
    configMap:
      name: ${CATALOG_CONTROL_CONFIG_MAP}
extraVolumeMounts:
  - name: catalog-control
    mountPath: /app/config/additional_environment.rb
    subPath: additional_environment.rb
    readOnly: true
  - name: catalog-control
    mountPath: ${CATALOG_CONTROL_MOUNT_PATH}
    readOnly: true
EOF
fi

proof="$STATE_ROOT/openproject-release.sha256"
verify_chart() {
  local extra=()
  if is_refinement_catalog_composition; then
    extra=(--secret "$CATALOG_CONTROL_SECRET_NAME")
  fi
  python3 "$platform_repo/scripts/dev_integration_helm.py" "$1" \
    --namespace "$NAMESPACE" --release "$OPENPROJECT_RELEASE" --state "$proof" \
    --chart "$chart" --values "$RENDERED_DIR/openproject-values.yaml" \
    --secret "$OPENPROJECT_ADMIN_SECRET" "${extra[@]}"
}

if verify_chart check; then
  wait_for_openproject_ready
else
  rm -f "$proof"
  GOMEMLIMIT=512MiB GOMAXPROCS=2 helm_cmd upgrade --install "$OPENPROJECT_RELEASE" "$chart" \
    --namespace "$NAMESPACE" --create-namespace --wait --timeout 15m \
    --values "$RENDERED_DIR/openproject-values.yaml"
  wait_for_openproject_ready
  verify_chart record || echo "OpenProject will verify through Helm again on next startup." >&2
fi

env \
  KUBECTL="${DEVINT_KUBECTL:-k3s kubectl}" \
  OPENPROJECT_NAMESPACE="${NAMESPACE}" \
  OPENPROJECT_DEPLOYMENT="$(openproject_web_deployment)" \
  OPENPROJECT_ADMIN_SECRET_NAME="${OPENPROJECT_ADMIN_SECRET}" \
  OPENPROJECT_ADMIN_FORCE_PASSWORD_CHANGE=false \
  "${platform_repo}/products/openproject/scripts/openproject_sync_admin_password.sh"

backlog_script="${platform_repo}/products/openproject/scripts/openproject_configure_idea_backlog.sh"
delivery_art_script="${platform_repo}/products/openproject/scripts/openproject_configure_delivery_art.sh"
identity_helper="${platform_repo}/products/openproject/scripts/openproject_provision_identity.sh"
rm -f "${OPENPROJECT_API_TOKEN_FILE}"

run_platform_admin_capture \
  "${OPENPROJECT_BACKLOG_RAW}" \
  "__OPENPROJECT_IDEA_BACKLOG_END__" \
  env \
  KUBECTL="${DEVINT_KUBECTL:-k3s kubectl}" \
  OPENPROJECT_NAMESPACE="${NAMESPACE}" \
  OPENPROJECT_DEPLOYMENT="$(openproject_web_deployment)" \
  "${backlog_script}"
extract_marked_json \
  "${OPENPROJECT_BACKLOG_RAW}" \
  "__OPENPROJECT_IDEA_BACKLOG_BEGIN__" \
  "__OPENPROJECT_IDEA_BACKLOG_END__" \
  "${OPENPROJECT_BACKLOG_JSON}"

run_platform_admin_capture \
  "${OPENPROJECT_DELIVERY_ART_RAW}" \
  "__OPENPROJECT_DELIVERY_ART_END__" \
  env \
  KUBECTL="${DEVINT_KUBECTL:-k3s kubectl}" \
  OPENPROJECT_NAMESPACE="${NAMESPACE}" \
  OPENPROJECT_DEPLOYMENT="$(openproject_web_deployment)" \
  OPENPROJECT_DELIVERY_PI_NAMES="${OPENPROJECT_DELIVERY_PI_NAMES:-}" \
  "${delivery_art_script}"
extract_marked_json \
  "${OPENPROJECT_DELIVERY_ART_RAW}" \
  "__OPENPROJECT_DELIVERY_ART_BEGIN__" \
  "__OPENPROJECT_DELIVERY_ART_END__" \
  "${OPENPROJECT_DELIVERY_ART_JSON}"

# Configure already runs the same view synchronization with the same PI inputs.
# Reuse its marked result. A missing/invalid result must still fail startup.
extract_marked_json \
  "${OPENPROJECT_DELIVERY_ART_RAW}" \
  "__OPENPROJECT_DELIVERY_ART_VIEWS_BEGIN__" \
  "__OPENPROJECT_DELIVERY_ART_VIEWS_END__" \
  "${OPENPROJECT_DELIVERY_ART_VIEWS_JSON}"

run_platform_admin_capture \
  "${OPENPROJECT_IDENTITY_RAW}" \
  "__OPENPROJECT_IDENTITY_PROVISION_END__" \
  env \
  KUBECTL="${DEVINT_KUBECTL:-k3s kubectl}" \
  OPENPROJECT_NAMESPACE="${NAMESPACE}" \
  OPENPROJECT_DEPLOYMENT="$(openproject_web_deployment)" \
  TARGET_LOGIN=operator-orchestration-service \
  TARGET_FIRSTNAME=Operator \
  TARGET_LASTNAME=Orchestration-Service \
  TARGET_MAIL=operator-orchestration-service@devint.local.invalid \
  TARGET_PROJECT_IDENTIFIER=workspace-proposals \
  TARGET_PROJECT_IDENTIFIERS_JSON='["workspace-proposals","workspace-delivery-art"]' \
  TARGET_TOKEN_NAME=devint-operator-orchestration-service \
  ROTATE_API_TOKEN=true \
  ISSUE_API_TOKEN=true \
  OPENPROJECT_API_TOKEN_OUTPUT_PATH="${OPENPROJECT_API_TOKEN_FILE}" \
  TARGET_ROLE_NAMES_JSON='["Reader","Work package creator","Work package editor","Work package structure editor"]' \
  TARGET_PROJECT_ROLE_NAMES_JSON='{"workspace-delivery-art":["Reader","Work package creator","Work package editor","Work package structure editor","Project membership manager"]}' \
  "${identity_helper}"
extract_marked_json \
  "${OPENPROJECT_IDENTITY_RAW}" \
  "__OPENPROJECT_IDENTITY_PROVISION_BEGIN__" \
  "__OPENPROJECT_IDENTITY_PROVISION_END__" \
  "${OPENPROJECT_IDENTITY_JSON}"

workspace_repo="${WORKSPACE_ROOT}/workspace-governance"

WGCF_WORKSPACE_OPERATIONS_IMPLEMENTATION_REF="${wgcf_implementation_ref}" \
python3 - "${OPENPROJECT_BACKLOG_JSON}" "${OPENPROJECT_DELIVERY_ART_JSON}" "${OPENPROJECT_IDENTITY_JSON}" "${BROKER_ENV_FILE}" "$(openproject_internal_url)" "$(openproject_operator_host)" "${BROKER_CALLER_SECRET}" "${BROKER_CALLER_ID}" "${workspace_repo}" "${OPENPROJECT_API_TOKEN_FILE}" "${OPERATOR}" "${TEMPORAL_ADDRESS}" "${TEMPORAL_WORKFLOW_NAMESPACE}" "${CGG_WORK_DESIGN_BASE_URL:-}" "${GOVERNED_AI_GATEWAY_BASE_URL:-}" "${CONSOLE_CALLER_SECRET}" "${DELIVERY_ART_OPERATOR_CALLER_SECRET}" "${DELIVERY_ART_OPERATOR_CALLER_ID}" "${DELIVERY_SOURCE_EXECUTOR_SECRET}" "${PROTOTYPE_CLOSURE_WGCF_CALLER_SECRET}" "${PROTOTYPE_CLOSURE_WGCF_CALLER_ID}" "${BROKER_SHARED_SECRET}" <<'PY'
import json
import os
import pathlib
import sys
import yaml
from urllib.parse import urlsplit

backlog = json.loads(pathlib.Path(sys.argv[1]).read_text())
delivery = json.loads(pathlib.Path(sys.argv[2]).read_text())
identity = json.loads(pathlib.Path(sys.argv[3]).read_text())
target = pathlib.Path(sys.argv[4])
base_url = sys.argv[5]
host_header = sys.argv[6]
caller_secret = sys.argv[7]
caller_id = sys.argv[8]
workspace_repo = pathlib.Path(sys.argv[9])
token_path = pathlib.Path(sys.argv[10])
operator = sys.argv[11]
temporal_address = sys.argv[12]
temporal_namespace = sys.argv[13]
work_design_context_base_url = sys.argv[14]
work_design_gateway_base_url = sys.argv[15]
console_caller_secret = sys.argv[16]
delivery_art_operator_caller_secret = sys.argv[17]
delivery_art_operator_caller_id = sys.argv[18]
source_executor_secret = sys.argv[19]
prototype_closure_wgcf_caller_secret = sys.argv[20]
prototype_closure_wgcf_caller_id = sys.argv[21]
shared_caller_secret = sys.argv[22]
delivery_art_mutation_enabled = os.environ.get(
    "OOS_DELIVERY_ART_MUTATION_ENABLED", "false"
).strip().lower()
if delivery_art_mutation_enabled not in {"true", "false"}:
    raise SystemExit("OOS_DELIVERY_ART_MUTATION_ENABLED must be true or false")
delivery_art_writer_topology = (
    os.environ.get("OOS_DELIVERY_ART_WRITER_TOPOLOGY", "single-writer").strip()
    if delivery_art_mutation_enabled == "true"
    else ""
)
delivery_art_wgcf_base_url = os.environ.get(
    "WGCF_DELIVERY_ART_BASE_URL",
    os.environ.get("WGCF_REPOSITORY_READINESS_BASE_URL", ""),
)
delivery_art_wgcf_caller_id = os.environ.get(
    "WGCF_DELIVERY_ART_CALLER_ID",
    os.environ.get("WGCF_REPOSITORY_READINESS_CALLER_ID", "operator-orchestration-service"),
)
delivery_art_wgcf_caller_secret = os.environ.get(
    "WGCF_DELIVERY_ART_CALLER_SECRET",
    os.environ.get("WGCF_REPOSITORY_READINESS_CALLER_SECRET", ""),
)
wgcf_base_url = (
    "http://workspace-governance-control-fabric-api."
    f"devint-governance-control-fabric-{operator}.svc:8080"
)
workspace_operations_base_url = os.environ.get("WGCF_WORKSPACE_INTAKE_BASE_URL", "")
workspace_operations_enabled = (
    os.environ.get("OOS_WORKSPACE_INTAKE_ENABLED", "false") == "true"
    and os.environ.get("OOS_WORKSPACE_INVENTORY_ENABLED", "false") == "true"
)
wgcf_service_identity_ref = ""
if workspace_operations_enabled:
    workspace_operations_host = urlsplit(workspace_operations_base_url).hostname or ""
    workspace_operations_host_parts = workspace_operations_host.split(".")
    if len(workspace_operations_host_parts) < 4:
        raise SystemExit("WGCF Workspace Intake endpoint does not identify its Kubernetes namespace")
    wgcf_service_identity_ref = (
        f"kubernetes://{workspace_operations_host_parts[1]}/serviceaccount/"
        f"{workspace_operations_host_parts[0]}"
    )
wgcf_implementation_ref = os.environ["WGCF_WORKSPACE_OPERATIONS_IMPLEMENTATION_REF"]

backlog_types = {entry["name"]: entry["id"] for entry in backlog["types"]}
backlog_statuses = {entry["name"]: entry["id"] for entry in backlog["statuses"]}
backlog_custom_fields = {
    entry["name"]: entry["id"] for entry in backlog["project"]["work_package_custom_fields"]
}
delivery_types = {entry["name"]: entry["id"] for entry in delivery["types"]}
delivery_statuses = {entry["name"]: entry["id"] for entry in delivery["statuses"]}
delivery_custom_fields = {
    entry["name"]: entry["id"] for entry in delivery["project"]["work_package_custom_fields"]
}

contracts_root = workspace_repo / "contracts"
repos = yaml.safe_load((contracts_root / "repos.yaml").read_text())["repos"]
products = yaml.safe_load((contracts_root / "products.yaml").read_text())["products"]
components = yaml.safe_load((contracts_root / "components.yaml").read_text())["components"]

owner_tokens = sorted(
    {
        *[
            f"repo:{name}"
            for name, spec in repos.items()
            if spec.get("lifecycle") == "active"
        ],
        *[
            f"product:{name}"
            for name, spec in products.items()
            if spec.get("lifecycle") != "retired"
        ],
        *[
            f"component:{name}"
            for name, spec in components.items()
            if spec.get("lifecycle") == "active"
        ],
    }
)
scope_tokens = owner_tokens

token = token_path.read_text().strip()
target.write_text(
    "\n".join(
        [
            "HOST=0.0.0.0",
            "PORT=8080",
            "SERVICE_VERSION=0.1.0-devint",
            "OOS_RUNTIME_PROFILE=dev-integration",
            (
                "CALLER_ALLOWED_IDS="
                f"{caller_id},governance-operations-console,{delivery_art_operator_caller_id},"
                f"{prototype_closure_wgcf_caller_id}"
            ),
            f"CALLER_AUTH_SHARED_SECRET={shared_caller_secret}",
            "CALLER_AUTH_SECRETS_JSON=" + json.dumps({
                caller_id: caller_secret,
                "governance-operations-console": console_caller_secret,
                delivery_art_operator_caller_id: delivery_art_operator_caller_secret,
                prototype_closure_wgcf_caller_id: prototype_closure_wgcf_caller_secret,
            }, separators=(",", ":")),
            f"OPENPROJECT_BASE_URL={base_url}",
            f"OPENPROJECT_HOST_HEADER={host_header}",
            "OPENPROJECT_PROJECT_IDENTIFIER=workspace-proposals",
            "OPENPROJECT_DELIVERY_PROJECT_IDENTIFIER=workspace-delivery-art",
            f"OPENPROJECT_API_TOKEN={token}",
            f"OPENPROJECT_IDEA_TYPE_ID={backlog_types['Idea']}",
            f"OPENPROJECT_CAPTURED_STATUS_ID={backlog_statuses['captured']}",
            f"OPENPROJECT_TRIAGED_STATUS_ID={backlog_statuses['triaged']}",
            f"OPENPROJECT_PARKED_STATUS_ID={backlog_statuses['parked']}",
            f"OPENPROJECT_ACCEPTED_STATUS_ID={backlog_statuses['accepted']}",
            f"OPENPROJECT_REJECTED_STATUS_ID={backlog_statuses['rejected']}",
            f"OPENPROJECT_IMPLEMENTED_STATUS_ID={backlog_statuses['implemented']}",
            f"OPENPROJECT_DELIVERY_TOP_LEVEL_TYPE_ID={delivery_types['Epic']}",
            f"OPENPROJECT_DELIVERY_NEW_STATUS_ID={delivery_statuses['new']}",
            f"OPENPROJECT_CUSTOM_FIELD_SOURCE_SURFACE_ID={backlog_custom_fields['Source Surface']}",
            f"OPENPROJECT_CUSTOM_FIELD_SOURCE_REFERENCE_ID={backlog_custom_fields['Source Reference']}",
            f"OPENPROJECT_CUSTOM_FIELD_DELIVERY_REF_ID={backlog_custom_fields['Delivery Ref']}",
            f"OPENPROJECT_CUSTOM_FIELD_SUSPECTED_OWNER_ID={backlog_custom_fields['Suspected Owner']}",
            f"OPENPROJECT_CUSTOM_FIELD_AFFECTED_SCOPE_ID={backlog_custom_fields['Affected Scope']}",
            f"OPENPROJECT_CUSTOM_FIELD_TRUST_BOUNDARY_AREAS_ID={backlog_custom_fields['Trust Boundary Areas']}",
            f"OPENPROJECT_CUSTOM_FIELD_TRIAGE_CONFIDENCE_ID={backlog_custom_fields['Triage Confidence']}",
            f"OPENPROJECT_CUSTOM_FIELD_AI_ASSIST_LANE_ID={backlog_custom_fields['AI Assist Lane']}",
            f"OPENPROJECT_CUSTOM_FIELD_PROPOSAL_WORKFLOW_STATE_ID={backlog_custom_fields['Proposal Workflow State']}",
            f"OPENPROJECT_DELIVERY_CUSTOM_FIELD_ORIGIN_IDEA_REF_ID={delivery_custom_fields['Origin Idea Ref']}",
            f"OPENPROJECT_DELIVERY_CUSTOM_FIELD_PM2_PHASE_ID={delivery_custom_fields['PM² Phase']}",
            f"OPENPROJECT_DELIVERY_CUSTOM_FIELD_TARGET_PI_ID={delivery_custom_fields['Target PI']}",
            f"WORKSPACE_OWNER_TOKENS_JSON={json.dumps(owner_tokens)}",
            f"WORKSPACE_SCOPE_TOKENS_JSON={json.dumps(scope_tokens)}",
            "WGCF_ART_READINESS_MODE=required",
            f"WGCF_ART_READINESS_BASE_URL={wgcf_base_url}",
            f"WGCF_DELIVERY_ART_BASE_URL={delivery_art_wgcf_base_url}",
            f"WGCF_DELIVERY_ART_CALLER_ID={delivery_art_wgcf_caller_id}",
            f"WGCF_DELIVERY_ART_CALLER_SECRET={delivery_art_wgcf_caller_secret}",
            f"OOS_DELIVERY_ART_MUTATION_ENABLED={delivery_art_mutation_enabled}",
            f"OOS_DELIVERY_ART_WRITER_TOPOLOGY={delivery_art_writer_topology}",
            "OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON=" + json.dumps({
                "governance-operations-console": f"operator:{operator}",
                delivery_art_operator_caller_id: delivery_art_operator_caller_id,
            }, separators=(",", ":")),
            "OOS_DELIVERY_WORK_SESSION_EXECUTOR_ID=delivery-source-executor",
            f"OOS_DELIVERY_WORK_SESSION_EXECUTOR_SECRET={source_executor_secret}",
            "OOS_DELIVERY_WORK_SESSION_EXECUTOR_SOCKET_PATH=/var/run/oos-source-executor/executor.sock",
            "OOS_ART_WORK_STATE_ROOT=/var/lib/oos/delivery-art/work",
            "OOS_LIFECYCLE_TRANSITION_ENABLED=true",
            "OOS_LIFECYCLE_TRANSITION_STATE_ROOT=/var/lib/oos/lifecycle-transitions",
            "OOS_LIFECYCLE_TRANSITION_WRITER_BINDINGS_JSON=" + json.dumps({
                "governance-operations-console": ["proposal", "prototype"],
                prototype_closure_wgcf_caller_id: ["workspace-governance-control-fabric"],
                caller_id: [
                    "operator-orchestration-service",
                    "delivery-ingress-policy",
                    "delivery-ingress-adapter",
                    "prototype-ingress-policy",
                    "prototype-ingress-adapter",
                ],
            }, separators=(",", ":")),
            f"OOS_MODEL_PROFILE_REQUEST_ENABLED={os.environ.get('OOS_MODEL_PROFILE_REQUEST_ENABLED', 'false')}",
            "OOS_MODEL_PROFILE_REQUEST_STATE_ROOT=/var/lib/oos/model-profile-requests",
            "OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON=" + json.dumps(json.loads(os.environ.get('OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON', '{}')), separators=(',', ':')),
            f"OOS_MODEL_PROFILE_FULFILLMENT_CALLER_IDS={os.environ.get('OOS_MODEL_PROFILE_FULFILLMENT_CALLER_IDS', '')}",
            f"OOS_ORCHESTRATION_RUNTIME_ENABLED={os.environ.get('OOS_ORCHESTRATION_RUNTIME_ENABLED', 'false')}",
            f"OOS_ORCHESTRATION_WORKER_ENABLED={os.environ.get('OOS_ORCHESTRATION_WORKER_ENABLED', 'false')}",
            f"OOS_ORCHESTRATION_EXECUTION_AUTHORIZED={os.environ.get('OOS_ORCHESTRATION_EXECUTION_AUTHORIZED', 'false')}",
            f"OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_PATH={os.environ.get('OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_PATH', '')}",
            f"OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_DIGEST={os.environ.get('OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_DIGEST', '')}",
            f"OOS_TEMPORAL_ADDRESS={os.environ.get('OOS_TEMPORAL_ADDRESS', temporal_address)}",
            f"OOS_TEMPORAL_NAMESPACE={os.environ.get('OOS_TEMPORAL_NAMESPACE', temporal_namespace)}",
            "OOS_TEMPORAL_IDENTITY=operator-orchestration-service-api",
            f"CGG_WORK_DESIGN_BASE_URL={work_design_context_base_url}",
            f"CGG_WORK_DESIGN_CALLER_ID={os.environ.get('CGG_WORK_DESIGN_CALLER_ID', '')}",
            f"GOVERNED_AI_GATEWAY_BASE_URL={work_design_gateway_base_url}",
            f"OOS_AGENT_CONSOLE_ENABLED={os.environ.get('OOS_AGENT_CONSOLE_ENABLED', 'false')}",
            "OOS_AGENT_CONSOLE_STATE_ROOT=/var/lib/oos/agent-console",
            "OOS_AGENT_CONSOLE_CALLER_OPERATOR_BINDINGS_JSON=" + json.dumps({
                "governance-operations-console": f"operator:{operator}",
            }, separators=(",", ":")),
            f"CGG_AGENT_CONSOLE_BASE_URL={os.environ.get('CGG_AGENT_CONSOLE_BASE_URL', '')}",
            f"CGG_AGENT_CONSOLE_CALLER_ID={os.environ.get('CGG_AGENT_CONSOLE_CALLER_ID', '')}",
            f"CGG_REFINEMENT_BASE_URL={os.environ.get('CGG_REFINEMENT_BASE_URL', '')}",
            f"CGG_REFINEMENT_CALLER_ID={os.environ.get('CGG_REFINEMENT_CALLER_ID', '')}",
            f"WGCF_REPOSITORY_READINESS_BASE_URL={os.environ.get('WGCF_REPOSITORY_READINESS_BASE_URL', '')}",
            f"WGCF_REPOSITORY_READINESS_CALLER_ID={os.environ.get('WGCF_REPOSITORY_READINESS_CALLER_ID', '')}",
            f"OPENPROJECT_CATALOG_CONTROL_BASE_URL={os.environ.get('OPENPROJECT_CATALOG_CONTROL_BASE_URL', '')}",
            f"OOS_REFINEMENT_RUNTIME_ENABLED={os.environ.get('OOS_REFINEMENT_RUNTIME_ENABLED', 'false')}",
            f"OOS_REFINEMENT_WORKER_ENABLED={os.environ.get('OOS_REFINEMENT_WORKER_ENABLED', 'false')}",
            f"OOS_REFINEMENT_EXECUTION_AUTHORIZED={os.environ.get('OOS_REFINEMENT_EXECUTION_AUTHORIZED', 'false')}",
            f"OOS_WORKSPACE_INTAKE_ENABLED={os.environ.get('OOS_WORKSPACE_INTAKE_ENABLED', 'false')}",
            "OOS_WORKSPACE_INTAKE_STATE_ROOT=/var/lib/oos/workspace-intake",
            "OOS_WORKSPACE_INTAKE_AUTHORITY_ROOT=/sources/workspace-governance",
            "OOS_WORKSPACE_INTAKE_GITHUB_OWNER=mfshaf7",
            "OOS_WORKSPACE_INTAKE_GITHUB_REPOSITORY_ID=1212447211",
            "OOS_WORKSPACE_INTAKE_TOKEN_FILE=/var/run/oos/workspace-intake/installation-token",
            f"WGCF_WORKSPACE_INTAKE_BASE_URL={workspace_operations_base_url}",
            f"WGCF_WORKSPACE_INTAKE_CALLER_ID={os.environ.get('WGCF_WORKSPACE_INTAKE_CALLER_ID', '')}",
            f"WGCF_WORKSPACE_INTAKE_IMPLEMENTATION_REF={wgcf_implementation_ref}",
            f"WGCF_WORKSPACE_INTAKE_SERVICE_IDENTITY_REF={wgcf_service_identity_ref}",
            f"OOS_WORKSPACE_INVENTORY_ENABLED={os.environ.get('OOS_WORKSPACE_INVENTORY_ENABLED', 'false')}",
            "OOS_WORKSPACE_INVENTORY_STATE_ROOT=/var/lib/oos/workspace-inventory",
            "OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT=/sources/workspace-governance",
            f"WGCF_WORKSPACE_INVENTORY_BASE_URL={os.environ.get('WGCF_WORKSPACE_INVENTORY_BASE_URL', '')}",
            f"WGCF_WORKSPACE_INVENTORY_CALLER_ID={os.environ.get('WGCF_WORKSPACE_INVENTORY_CALLER_ID', '')}",
            "",
        ]
    )
)
PY

kubectl_cmd -n "${NAMESPACE}" create secret generic "${BROKER_ENV_SECRET}" \
  --from-env-file="${BROKER_ENV_FILE}" \
  --dry-run=client -o yaml | kubectl_cmd apply -f -

operator_repo="$(repo_path operator-orchestration-service)"
activation_id="$(python3 -c 'import uuid; print(uuid.uuid4())')"
cat >"${RENDERED_DIR}/broker.yaml" <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${BROKER_DEPLOYMENT}
  namespace: ${NAMESPACE}
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: ${BROKER_DEPLOYMENT}
  template:
    metadata:
      annotations:
        governance.workspace/profile-activation: "$activation_id"
      labels:
        app.kubernetes.io/name: ${BROKER_DEPLOYMENT}
        orchestration.workspace/identity: oos-api
    spec:
      automountServiceAccountToken: false
      initContainers:
        - name: prepare-runtime
          image: node:22-bookworm-slim
          command:
            - /bin/sh
            - -ec
            - |
              cp /source/package.json /source/package-lock.json /runtime/
              cp -R /source/src /source/contracts /runtime/
              cp -R /source/templates /runtime/
              install -d /runtime/scripts
              install -m 0644 \
                /source/scripts/workspace_intake_source.py \
                /source/scripts/workspace_inventory_source.py \
                /runtime/scripts/
              chown -R 1000:1000 /work-session-state
              chown -R 1000:1000 /lifecycle-transition-state
              chown -R 1000:1000 /workspace-intake-state
              chown -R 1000:1000 /workspace-inventory-state
              chown -R 1000:1000 /agent-console-state
              chown -R 1000:1000 /model-profile-request-state
              chown -R 1000:1000 /runtime
              node /source/dev-integration/profiles/accepted-idea-delivery/scripts/install_runtime_dependencies.mjs
          volumeMounts:
            - name: npm-cache
              mountPath: /npm-cache
            - name: operator-source
              mountPath: /source
              readOnly: true
            - name: broker-runtime
              mountPath: /runtime
            - name: delivery-work-session-state
              mountPath: /work-session-state
            - name: lifecycle-transition-state
              mountPath: /lifecycle-transition-state
            - name: workspace-intake-state
              mountPath: /workspace-intake-state
            - name: workspace-inventory-state
              mountPath: /workspace-inventory-state
            - name: agent-console-state
              mountPath: /agent-console-state
            - name: model-profile-request-state
              mountPath: /model-profile-request-state
      containers:
        - name: ${BROKER_DEPLOYMENT}
          image: ${BROKER_RUNTIME_IMAGE}
          command:
            - /bin/sh
            - -ec
            - |
              command -v git >/dev/null
              command -v python3 >/dev/null
              exec node src/server.js
          envFrom:
            - secretRef:
                name: ${BROKER_ENV_SECRET}
          env:
            - name: ${WORK_DESIGN_CALLER_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${WORK_DESIGN_CALLER_SECRET_NAME}
                  key: ${WORK_DESIGN_CALLER_SECRET_KEY}
                  optional: true
            - name: ${REFINEMENT_CGG_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${REFINEMENT_CGG_SECRET_KEY}
                  optional: true
            - name: ${AGENT_CONSOLE_CGG_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${AGENT_CONSOLE_BINDING_SECRET_NAME}
                  key: ${AGENT_CONSOLE_CGG_SECRET_KEY}
                  optional: true
            - name: ${CATALOG_WGCF_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${CATALOG_WGCF_SECRET_KEY}
                  optional: true
            - name: ${WORKSPACE_INTAKE_WGCF_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${WORKSPACE_INTAKE_WGCF_SECRET_KEY}
                  optional: true
            - name: ${WORKSPACE_INVENTORY_WGCF_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${WORKSPACE_INVENTORY_WGCF_SECRET_KEY}
                  optional: true
            - name: ${CATALOG_CONTROL_TOKEN_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${CATALOG_CONTROL_SECRET_NAME}
                  key: ${CATALOG_CONTROL_TOKEN_KEY}
                  optional: true
          ports:
            - containerPort: 8080
              name: http
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            initialDelaySeconds: 5
            periodSeconds: 10
          livenessProbe:
            httpGet:
              path: /healthz
              port: http
            initialDelaySeconds: 5
            periodSeconds: 10
          workingDir: /runtime
          volumeMounts:
            - name: broker-runtime
              mountPath: /runtime
            - name: delivery-source-executor
              mountPath: /var/run/oos-source-executor
            - name: delivery-work-session-state
              mountPath: /var/lib/oos/delivery-art/work
            - name: lifecycle-transition-state
              mountPath: /var/lib/oos/lifecycle-transitions
            - name: workspace-intake-state
              mountPath: /var/lib/oos/workspace-intake
            - name: workspace-inventory-state
              mountPath: /var/lib/oos/workspace-inventory
            - name: agent-console-state
              mountPath: /var/lib/oos/agent-console
            - name: workspace-governance-source
              mountPath: /sources/workspace-governance
              readOnly: true
            - name: workspace-intake-identity
              mountPath: ${WORKSPACE_INTAKE_IDENTITY_MOUNT_PATH}
              readOnly: true
            - name: model-profile-request-state
              mountPath: /var/lib/oos/model-profile-requests
            - name: orchestration-activation
              mountPath: /var/run/oos/orchestration-activation
              readOnly: true
      volumes:
        - name: npm-cache
          hostPath:
            path: ${NPM_CACHE_ROOT}
            type: Directory
        - name: operator-source
          hostPath:
            path: ${operator_repo}
            type: Directory
        - name: broker-runtime
          emptyDir: {}
        - name: delivery-source-executor
          hostPath:
            path: ${DELIVERY_SOURCE_EXECUTOR_DIR}
            type: Directory
        - name: delivery-work-session-state
          hostPath:
            path: ${DELIVERY_WORK_SESSION_STATE}
            type: Directory
        - name: lifecycle-transition-state
          hostPath:
            path: ${LIFECYCLE_TRANSITION_STATE}
            type: Directory
        - name: workspace-intake-state
          hostPath:
            path: ${WORKSPACE_INTAKE_STATE}
            type: Directory
        - name: workspace-inventory-state
          hostPath:
            path: ${WORKSPACE_INVENTORY_STATE}
            type: Directory
        - name: agent-console-state
          hostPath:
            path: ${AGENT_CONSOLE_STATE}
            type: Directory
        - name: model-profile-request-state
          hostPath:
            path: ${MODEL_PROFILE_REQUEST_STATE}
            type: Directory
        - name: orchestration-activation
          hostPath:
            path: ${ORCHESTRATION_ACTIVATION_ROOT}
            type: Directory
        - name: workspace-governance-source
          hostPath:
            path: ${workspace_repo}
            type: Directory
        - name: workspace-intake-identity
          secret:
            secretName: ${WORKSPACE_INTAKE_IDENTITY_SECRET_NAME}
            optional: true
---
apiVersion: v1
kind: Service
metadata:
  name: ${BROKER_SERVICE}
  namespace: ${NAMESPACE}
spec:
  selector:
    app.kubernetes.io/name: ${BROKER_DEPLOYMENT}
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${ORCHESTRATION_WORKER_SERVICE_ACCOUNT}
  namespace: ${NAMESPACE}
automountServiceAccountToken: false
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${ORCHESTRATION_WORKER_DEPLOYMENT}
  namespace: ${NAMESPACE}
spec:
  replicas: ${orchestration_worker_replicas}
  selector:
    matchLabels:
      app.kubernetes.io/name: ${ORCHESTRATION_WORKER_DEPLOYMENT}
  template:
    metadata:
      annotations:
        governance.workspace/profile-activation: "$activation_id"
      labels:
        app.kubernetes.io/name: ${ORCHESTRATION_WORKER_DEPLOYMENT}
        app.kubernetes.io/part-of: operator-orchestration-service
        orchestration.workspace/identity: oos-workflow-worker
    spec:
      automountServiceAccountToken: false
      serviceAccountName: ${ORCHESTRATION_WORKER_SERVICE_ACCOUNT}
      initContainers:
        - name: prepare-runtime
          image: node:22-bookworm-slim
          command:
            - /bin/sh
            - -ec
            - |
              cp /source/package.json /source/package-lock.json /runtime/
              cp -R /source/src /source/contracts /runtime/
              cp -R /source/templates /runtime/
              chown -R 1000:1000 /runtime
              node /source/dev-integration/profiles/accepted-idea-delivery/scripts/install_runtime_dependencies.mjs
          volumeMounts:
            - name: npm-cache
              mountPath: /npm-cache
            - name: operator-source
              mountPath: /source
              readOnly: true
            - name: worker-runtime
              mountPath: /runtime
      containers:
        - name: orchestration-worker
          image: node:22-bookworm-slim
          command:
            - node
            - src/orchestration-worker.js
            - run
          env:
            - name: OOS_ORCHESTRATION_RUNTIME_ENABLED
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_ORCHESTRATION_RUNTIME_ENABLED
            - name: OOS_ORCHESTRATION_WORKER_ENABLED
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_ORCHESTRATION_WORKER_ENABLED
            - name: OOS_ORCHESTRATION_EXECUTION_AUTHORIZED
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_ORCHESTRATION_EXECUTION_AUTHORIZED
            - name: OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_PATH
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_PATH
            - name: OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_DIGEST
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_DIGEST
            - name: OOS_TEMPORAL_ADDRESS
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_TEMPORAL_ADDRESS
            - name: OOS_TEMPORAL_NAMESPACE
              valueFrom:
                secretKeyRef:
                  name: ${BROKER_ENV_SECRET}
                  key: OOS_TEMPORAL_NAMESPACE
            - name: OOS_TEMPORAL_IDENTITY
              value: oos-workflow-worker
          workingDir: /runtime
          volumeMounts:
            - name: worker-runtime
              mountPath: /runtime
            - name: orchestration-activation
              mountPath: /var/run/oos/orchestration-activation
              readOnly: true
      volumes:
        - name: npm-cache
          hostPath:
            path: ${NPM_CACHE_ROOT}
            type: Directory
        - name: operator-source
          hostPath:
            path: ${operator_repo}
            type: Directory
        - name: worker-runtime
          emptyDir: {}
        - name: orchestration-activation
          hostPath:
            path: ${ORCHESTRATION_ACTIVATION_ROOT}
            type: Directory
EOF

if is_refinement_catalog_composition; then
  cat >>"${RENDERED_DIR}/broker.yaml" <<EOF
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${REFINEMENT_WORKER_DEPLOYMENT}
  namespace: ${NAMESPACE}
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: ${REFINEMENT_WORKER_DEPLOYMENT}
  template:
    metadata:
      annotations:
        governance.workspace/profile-activation: "$activation_id"
      labels:
        app.kubernetes.io/name: ${REFINEMENT_WORKER_DEPLOYMENT}
        app.kubernetes.io/part-of: operator-orchestration-service
        orchestration.workspace/identity: oos-refinement-worker
    spec:
      automountServiceAccountToken: false
      serviceAccountName: ${ORCHESTRATION_WORKER_SERVICE_ACCOUNT}
      initContainers:
        - name: prepare-runtime
          image: node:22-bookworm-slim
          command:
            - /bin/sh
            - -ec
            - |
              cp /source/package.json /source/package-lock.json /runtime/
              cp -R /source/src /source/contracts /runtime/
              cp -R /source/templates /runtime/
              chown -R 1000:1000 /runtime
              node /source/dev-integration/profiles/accepted-idea-delivery/scripts/install_runtime_dependencies.mjs
          volumeMounts:
            - name: npm-cache
              mountPath: /npm-cache
            - name: operator-source
              mountPath: /source
              readOnly: true
            - name: worker-runtime
              mountPath: /runtime
      containers:
        - name: refinement-worker
          image: node:22-bookworm-slim
          command: ["node", "src/refinement-worker.js"]
          envFrom:
            - secretRef:
                name: ${BROKER_ENV_SECRET}
          env:
            - name: OOS_AGENT_CONSOLE_ENABLED
              value: "false"
            - name: OOS_TEMPORAL_IDENTITY
              value: operator-orchestration-service-refinement-worker
            - name: ${REFINEMENT_CGG_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${REFINEMENT_CGG_SECRET_KEY}
            - name: ${CATALOG_WGCF_SECRET_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${REFINEMENT_BINDING_SECRET_NAME}
                  key: ${CATALOG_WGCF_SECRET_KEY}
            - name: ${CATALOG_CONTROL_TOKEN_KEY}
              valueFrom:
                secretKeyRef:
                  name: ${CATALOG_CONTROL_SECRET_NAME}
                  key: ${CATALOG_CONTROL_TOKEN_KEY}
          readinessProbe:
            exec:
              command: ["sh", "-ec", "kill -0 1"]
            initialDelaySeconds: 5
            periodSeconds: 5
            failureThreshold: 1
          workingDir: /runtime
          volumeMounts:
            - name: worker-runtime
              mountPath: /runtime
      volumes:
        - name: npm-cache
          hostPath:
            path: ${NPM_CACHE_ROOT}
            type: Directory
        - name: operator-source
          hostPath:
            path: ${operator_repo}
            type: Directory
        - name: worker-runtime
          emptyDir: {}
EOF
fi

kubectl_cmd apply -f "${RENDERED_DIR}/broker.yaml"
kubectl_cmd -n "${NAMESPACE}" set env deployment/${BROKER_DEPLOYMENT} \
  CALLER_ALLOWED_IDS- CALLER_AUTH_SECRETS_JSON- >/dev/null
wait_for_broker_ready
if is_refinement_catalog_composition; then
  wait_for_refinement_worker_rollout
fi
work_design_state="$(work_design_runtime_state)"
if is_work_design_composition && [[ "${work_design_state}" != "ready" ]]; then
  echo "refused: composed Work Design runtime is ${work_design_state}." >&2
  exit 3
fi
refinement_catalog_state="$(refinement_catalog_runtime_state)"
if is_refinement_catalog_composition && [[ "${refinement_catalog_state}" != "ready" ]]; then
  echo "refused: composed Refinement and Catalog runtime is ${refinement_catalog_state}." >&2
  exit 3
fi
agent_console_state="$(agent_console_runtime_state)"
if agent_console_activation_enabled && [[ "${agent_console_state}" != "ready" ]]; then
  echo "refused: composed Agent Console runtime is ${agent_console_state}." >&2
  exit 3
fi
workspace_operations_identity="$(workspace_operations_identity_state)"
if is_refinement_catalog_composition &&
  [[ "${workspace_operations_identity}" != "ready" &&
    "${workspace_operations_identity}" != "credential-required" ]]; then
  echo "refused: Workspace Intake and Inventory identity projection is ${workspace_operations_identity}." >&2
  exit 3
fi
trap - ERR

printf 'dev-integration profile configured\nnamespace: %s\nbroker: svc/%s\nopenproject: svc/%s\n' \
  "${NAMESPACE}" "${BROKER_SERVICE}" "${OPENPROJECT_SERVICE}"
printf 'work design runtime: %s\n' "${work_design_state}"
printf 'refinement and catalog runtime: %s\n' "${refinement_catalog_state}"
printf 'agent console runtime: %s\n' "${agent_console_state}"
printf 'workspace operations identity: %s\n' "${workspace_operations_identity}"
