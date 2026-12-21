const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8080;
const DEFAULT_SERVICE_NAME = "operator-orchestration-service";
const DEFAULT_TEMPORAL_ADDRESS = "temporal-frontend.temporal.svc:7233";
const DEFAULT_TEMPORAL_NAMESPACE = "default";
export const ORCHESTRATION_API_TEMPORAL_IDENTITY =
  "operator-orchestration-service-api";
export const ORCHESTRATION_WORKER_TEMPORAL_IDENTITY = "oos-workflow-worker";

export const ORCHESTRATION_API_PROCESS_ROLE = "api";
export const ORCHESTRATION_WORKER_PROCESS_ROLE = "workflow-worker";

function parseInteger(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseCsv(value) {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseJsonStringArray(value) {
  if (!value?.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseCallerSecretMap(value, sharedSecret) {
  if (!value?.trim()) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(
      "CALLER_AUTH_SECRETS_JSON must be a valid JSON object of caller IDs to non-empty secrets.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(
      "CALLER_AUTH_SECRETS_JSON must be a JSON object of caller IDs to non-empty secrets.",
    );
  }

  const normalized = Object.entries(parsed).map(([callerId, secret]) => [
    callerId.trim(),
    typeof secret === "string" ? secret.trim() : "",
  ]);
  if (normalized.some(([callerId, secret]) => !callerId || !secret)) {
    throw new TypeError(
      "CALLER_AUTH_SECRETS_JSON caller IDs and secrets must be non-empty strings.",
    );
  }
  if (new Set(normalized.map(([callerId]) => callerId)).size !== normalized.length) {
    throw new TypeError(
      "CALLER_AUTH_SECRETS_JSON caller IDs must remain unique after normalization.",
    );
  }
  const secrets = normalized.map(([, secret]) => secret);
  if (new Set(secrets).size !== secrets.length || (sharedSecret && secrets.includes(sharedSecret))) {
    throw new TypeError(
      "CALLER_AUTH_SECRETS_JSON must use distinct secrets that differ from CALLER_AUTH_SHARED_SECRET.",
    );
  }
  return Object.fromEntries(normalized);
}

function parseCallerOperatorBindings(
  value,
  variableName = "OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON",
) {
  if (!value?.trim()) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(
      `${variableName} must be a valid JSON object.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(
      `${variableName} must be a JSON object.`,
    );
  }
  const normalized = Object.entries(parsed).map(([callerId, operatorId]) => [
    callerId.trim(),
    typeof operatorId === "string" ? operatorId.trim() : "",
  ]);
  if (normalized.some(([callerId, operatorId]) => !callerId || !operatorId)) {
    throw new TypeError(
      `${variableName} caller and operator IDs must be non-empty strings.`,
    );
  }
  if (new Set(normalized.map(([callerId]) => callerId)).size !== normalized.length) {
    throw new TypeError(
      `${variableName} caller IDs must remain unique after normalization.`,
    );
  }
  return Object.fromEntries(normalized);
}

function parseModelProfileOperatorBindings(value) {
  if (!value?.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(
      "OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON must be a valid JSON object.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(
      "OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON must be a JSON object.",
    );
  }
  const normalized = Object.entries(parsed).map(([callerId, operatorId]) => [
    callerId.trim(),
    typeof operatorId === "string" ? operatorId.trim() : "",
  ]);
  if (normalized.some(([callerId, operatorId]) => !callerId || !operatorId)) {
    throw new TypeError(
      "Model-profile request caller and operator IDs must be non-empty strings.",
    );
  }
  if (new Set(normalized.map(([callerId]) => callerId)).size !== normalized.length) {
    throw new TypeError(
      "Model-profile request caller IDs must remain unique after normalization.",
    );
  }
  return Object.fromEntries(normalized);
}

function parseCallerOwnerBindings(value) {
  if (!value?.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(
      "OOS_LIFECYCLE_TRANSITION_WRITER_BINDINGS_JSON must be a valid JSON object.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(
      "OOS_LIFECYCLE_TRANSITION_WRITER_BINDINGS_JSON must be a JSON object.",
    );
  }
  const normalized = {};
  for (const [rawCallerId, rawOwners] of Object.entries(parsed)) {
    const callerId = rawCallerId.trim();
    if (!callerId || !Array.isArray(rawOwners)) {
      throw new TypeError(
        "Lifecycle Transition writer bindings require caller IDs mapped to owner arrays.",
      );
    }
    const owners = rawOwners.map((owner) =>
      typeof owner === "string" ? owner.trim() : "");
    if (
      owners.length === 0 ||
      owners.some((owner) => !owner) ||
      new Set(owners).size !== owners.length
    ) {
      throw new TypeError(
        "Lifecycle Transition writer owner references must be non-empty and unique.",
      );
    }
    normalized[callerId] = owners;
  }
  return normalized;
}

function parseBoolean(value) {
  if (value === undefined || value === null || value === "") {
    return false;
  }
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function normalizeWgcfArtReadinessMode(env) {
  const explicitMode = env.WGCF_ART_READINESS_MODE;
  if (explicitMode !== undefined && explicitMode !== null && explicitMode !== "") {
    const normalized = String(explicitMode).trim().toLowerCase();
    if (["required", "enforced", "on"].includes(normalized)) {
      return "required";
    }
    return "off";
  }

  return parseBoolean(env.WGCF_ART_READINESS_REQUIRED) ? "required" : "off";
}

export function loadConfig(
  env = process.env,
  { orchestrationProcessRole = ORCHESTRATION_API_PROCESS_ROLE } = {},
) {
  if (
    ![
      ORCHESTRATION_API_PROCESS_ROLE,
      ORCHESTRATION_WORKER_PROCESS_ROLE,
    ].includes(orchestrationProcessRole)
  ) {
    throw new TypeError("Unsupported orchestration process role.");
  }
  const defaultTemporalIdentity =
    orchestrationProcessRole === ORCHESTRATION_WORKER_PROCESS_ROLE
      ? ORCHESTRATION_WORKER_TEMPORAL_IDENTITY
      : ORCHESTRATION_API_TEMPORAL_IDENTITY;
  const callerAuthSharedSecret = env.CALLER_AUTH_SHARED_SECRET ?? "";
  return {
    service: {
      name: DEFAULT_SERVICE_NAME,
      host: env.HOST ?? DEFAULT_HOST,
      port: parseInteger(env.PORT) ?? DEFAULT_PORT,
      version: env.SERVICE_VERSION ?? env.npm_package_version ?? "0.1.0-dev",
      gitCommit: env.GIT_COMMIT ?? null,
    },
    callerAuth: {
      allowedIds: parseCsv(env.CALLER_ALLOWED_IDS),
      callerSecrets: parseCallerSecretMap(
        env.CALLER_AUTH_SECRETS_JSON,
        callerAuthSharedSecret,
      ),
      sharedSecret: callerAuthSharedSecret,
    },
    openProject: {
      baseUrl: env.OPENPROJECT_BASE_URL ?? "",
      hostHeader: env.OPENPROJECT_HOST_HEADER ?? "",
      apiToken: env.OPENPROJECT_API_TOKEN ?? "",
      projectIdentifier: env.OPENPROJECT_PROJECT_IDENTIFIER ?? "workspace-proposals",
      deliveryProjectIdentifier: env.OPENPROJECT_DELIVERY_PROJECT_IDENTIFIER ?? "",
      ideaTypeId: parseInteger(env.OPENPROJECT_IDEA_TYPE_ID),
      deliveryTopLevelTypeId: parseInteger(env.OPENPROJECT_DELIVERY_TOP_LEVEL_TYPE_ID),
      capturedStatusId: parseInteger(env.OPENPROJECT_CAPTURED_STATUS_ID),
      triagedStatusId: parseInteger(env.OPENPROJECT_TRIAGED_STATUS_ID),
      parkedStatusId: parseInteger(env.OPENPROJECT_PARKED_STATUS_ID),
      acceptedStatusId: parseInteger(env.OPENPROJECT_ACCEPTED_STATUS_ID),
      rejectedStatusId: parseInteger(env.OPENPROJECT_REJECTED_STATUS_ID),
      implementedStatusId: parseInteger(env.OPENPROJECT_IMPLEMENTED_STATUS_ID),
      deliveryNewStatusId: parseInteger(env.OPENPROJECT_DELIVERY_NEW_STATUS_ID),
      customFieldSuspectedOwnerId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_SUSPECTED_OWNER_ID,
      ),
      customFieldAffectedScopeId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_AFFECTED_SCOPE_ID,
      ),
      customFieldTrustBoundaryAreasId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_TRUST_BOUNDARY_AREAS_ID,
      ),
      customFieldTriageConfidenceId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_TRIAGE_CONFIDENCE_ID,
      ),
      customFieldAiAssistLaneId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_AI_ASSIST_LANE_ID,
      ),
      customFieldSourceSurfaceId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_SOURCE_SURFACE_ID,
      ),
      customFieldSourceReferenceId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_SOURCE_REFERENCE_ID,
      ),
      customFieldDeliveryRefId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_DELIVERY_REF_ID,
      ),
      customFieldProposalWorkflowStateId: parseInteger(
        env.OPENPROJECT_CUSTOM_FIELD_PROPOSAL_WORKFLOW_STATE_ID,
      ),
      deliveryCustomFieldOriginIdeaRefId: parseInteger(
        env.OPENPROJECT_DELIVERY_CUSTOM_FIELD_ORIGIN_IDEA_REF_ID,
      ),
      deliveryCustomFieldPm2PhaseId: parseInteger(
        env.OPENPROJECT_DELIVERY_CUSTOM_FIELD_PM2_PHASE_ID,
      ),
      deliveryCustomFieldTargetPiId: parseInteger(
        env.OPENPROJECT_DELIVERY_CUSTOM_FIELD_TARGET_PI_ID,
      ),
    },
    ideaEvaluation: {
      ownerTokens: parseJsonStringArray(env.WORKSPACE_OWNER_TOKENS_JSON),
      scopeTokens: parseJsonStringArray(env.WORKSPACE_SCOPE_TOKENS_JSON),
    },
    wgcf: {
      deliveryArtBaseUrl: env.WGCF_DELIVERY_ART_BASE_URL ?? "",
      deliveryArtCallerId:
        env.WGCF_DELIVERY_ART_CALLER_ID ?? "operator-orchestration-service",
      deliveryArtCallerSecret: env.WGCF_DELIVERY_ART_CALLER_SECRET ?? "",
      artReadinessBaseUrl: env.WGCF_ART_READINESS_BASE_URL ?? "",
      artReadinessMode: normalizeWgcfArtReadinessMode(env),
    },
    deliveryArt: {
      mutationEnabled: parseBoolean(env.OOS_DELIVERY_ART_MUTATION_ENABLED),
      writerTopology: env.OOS_DELIVERY_ART_WRITER_TOPOLOGY?.trim() || null,
      workSession: {
        callerOperatorBindings: parseCallerOperatorBindings(
          env.OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON,
        ),
        executorId:
          env.OOS_DELIVERY_WORK_SESSION_EXECUTOR_ID?.trim() ||
          "delivery-source-executor",
        executorSecret:
          env.OOS_DELIVERY_WORK_SESSION_EXECUTOR_SECRET?.trim() || "",
        executorSocketPath:
          env.OOS_DELIVERY_WORK_SESSION_EXECUTOR_SOCKET_PATH?.trim() || "",
        lifecycleContext: {
          baseUrl: env.CGG_LIFECYCLE_BASE_URL?.trim() || "",
          budgetTokens: parseInteger(env.CGG_LIFECYCLE_BUDGET_TOKENS) ?? 3000,
          callerId:
            env.CGG_LIFECYCLE_CALLER_ID?.trim() ||
            "operator-orchestration-service",
          callerSecret: env.CGG_LIFECYCLE_CALLER_SECRET?.trim() || "",
        },
        sourceRealization: {
          enabled: parseBoolean(env.OOS_SOURCE_REALIZATION_ENABLED),
          gatewayBaseUrl: env.GOVERNED_AI_GATEWAY_BASE_URL?.trim() || "",
          profileId:
            env.OOS_SOURCE_REALIZATION_PROFILE_ID?.trim() ||
            "source-realization-v1",
        },
      },
    },
    workDesign: {
      contextBaseUrl: env.CGG_WORK_DESIGN_BASE_URL ?? "",
      contextCallerId:
        env.CGG_WORK_DESIGN_CALLER_ID ?? "operator-orchestration-service",
      contextCallerSecret: env.CGG_WORK_DESIGN_CALLER_SECRET ?? "",
      gatewayBaseUrl: env.GOVERNED_AI_GATEWAY_BASE_URL ?? "",
    },
    refinement: {
      contextBaseUrl: env.CGG_REFINEMENT_BASE_URL ?? "",
      contextCallerId:
        env.CGG_REFINEMENT_CALLER_ID ?? "operator-orchestration-service",
      contextCallerSecret: env.CGG_REFINEMENT_CALLER_SECRET ?? "",
      gatewayBaseUrl: env.GOVERNED_AI_GATEWAY_BASE_URL ?? "",
      runtimeEnabled: parseBoolean(env.OOS_REFINEMENT_RUNTIME_ENABLED),
      workerEnabled: parseBoolean(env.OOS_REFINEMENT_WORKER_ENABLED),
      executionAuthorized: parseBoolean(
        env.OOS_REFINEMENT_EXECUTION_AUTHORIZED,
      ),
    },
    agentConsole: {
      enabled: parseBoolean(env.OOS_AGENT_CONSOLE_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_AGENT_CONSOLE_STATE_ROOT?.trim() || undefined,
      operatorBindings: parseCallerOperatorBindings(
        env.OOS_AGENT_CONSOLE_CALLER_OPERATOR_BINDINGS_JSON,
        "OOS_AGENT_CONSOLE_CALLER_OPERATOR_BINDINGS_JSON",
      ),
      contextBaseUrl: env.CGG_AGENT_CONSOLE_BASE_URL?.trim() || "",
      contextCallerId:
        env.CGG_AGENT_CONSOLE_CALLER_ID?.trim() ||
        "operator-orchestration-service",
      contextCallerSecret:
        env.CGG_AGENT_CONSOLE_CALLER_SHARED_SECRET?.trim() || "",
      gatewayBaseUrl: env.GOVERNED_AI_GATEWAY_BASE_URL?.trim() || "",
      wgcfBaseUrl: env.WGCF_DELIVERY_ART_BASE_URL?.trim() || "",
      wgcfCallerId:
        env.WGCF_DELIVERY_ART_CALLER_ID?.trim() ||
        "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_DELIVERY_ART_CALLER_SECRET?.trim() || "",
    },
    catalog: {
      backendBaseUrl: env.OPENPROJECT_CATALOG_CONTROL_BASE_URL ?? "",
      backendToken: env.OPENPROJECT_CATALOG_CONTROL_TOKEN ?? "",
      hostHeader: env.OPENPROJECT_HOST_HEADER ?? "",
      readinessBaseUrl:
        env.WGCF_REPOSITORY_READINESS_BASE_URL ??
        env.WGCF_DELIVERY_ART_BASE_URL ??
        "",
      readinessCallerId:
        env.WGCF_REPOSITORY_READINESS_CALLER_ID ??
        env.WGCF_DELIVERY_ART_CALLER_ID ??
        "operator-orchestration-service",
      readinessCallerSecret:
        env.WGCF_REPOSITORY_READINESS_CALLER_SECRET ??
        env.WGCF_DELIVERY_ART_CALLER_SECRET ??
        "",
    },
    workspaceIntake: {
      enabled: parseBoolean(env.OOS_WORKSPACE_INTAKE_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_WORKSPACE_INTAKE_STATE_ROOT,
      authorityRoot: env.OOS_WORKSPACE_INTAKE_AUTHORITY_ROOT,
      python: env.OOS_WORKSPACE_INTAKE_PYTHON ?? "python3",
      owner: env.OOS_WORKSPACE_INTAKE_GITHUB_OWNER,
      repositoryId: env.OOS_WORKSPACE_INTAKE_GITHUB_REPOSITORY_ID,
      tokenFile: env.OOS_WORKSPACE_INTAKE_TOKEN_FILE,
      wgcfBaseUrl: env.WGCF_WORKSPACE_INTAKE_BASE_URL,
      wgcfCallerId: env.WGCF_WORKSPACE_INTAKE_CALLER_ID ?? "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_WORKSPACE_INTAKE_CALLER_SECRET,
      wgcfImplementationRef: env.WGCF_WORKSPACE_INTAKE_IMPLEMENTATION_REF,
      wgcfServiceIdentityRef: env.WGCF_WORKSPACE_INTAKE_SERVICE_IDENTITY_REF,
      instanceRecords: {
        enabled: parseBoolean(env.OOS_INSTANCE_RECORDS_ENABLED),
        instanceId: env.OOS_INSTANCE_ID?.trim(),
        baseUrl: env.WGCF_INSTANCE_RECORDS_BASE_URL ?? env.WGCF_WORKSPACE_INTAKE_BASE_URL,
      },
    },
    workspaceInventory: {
      instanceRecords: {
        enabled: parseBoolean(env.OOS_INSTANCE_RECORDS_ENABLED), instanceId: env.OOS_INSTANCE_ID?.trim(),
        baseUrl: env.WGCF_INSTANCE_RECORDS_BASE_URL ?? env.WGCF_WORKSPACE_INVENTORY_BASE_URL ?? env.WGCF_WORKSPACE_INTAKE_BASE_URL,
      },
      enabled: parseBoolean(env.OOS_WORKSPACE_INVENTORY_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_WORKSPACE_INVENTORY_STATE_ROOT,
      authorityRoot:
        env.OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT ??
        env.OOS_WORKSPACE_INTAKE_AUTHORITY_ROOT,
      python: env.OOS_WORKSPACE_INVENTORY_PYTHON ?? "python3",
      owner:
        env.OOS_WORKSPACE_INVENTORY_GITHUB_OWNER ??
        env.OOS_WORKSPACE_INTAKE_GITHUB_OWNER,
      repositoryId:
        env.OOS_WORKSPACE_INVENTORY_GITHUB_REPOSITORY_ID ??
        env.OOS_WORKSPACE_INTAKE_GITHUB_REPOSITORY_ID,
      tokenFile:
        env.OOS_WORKSPACE_INVENTORY_TOKEN_FILE ??
        env.OOS_WORKSPACE_INTAKE_TOKEN_FILE,
      wgcfBaseUrl:
        env.WGCF_WORKSPACE_INVENTORY_BASE_URL ??
        env.WGCF_WORKSPACE_INTAKE_BASE_URL,
      wgcfCallerId:
        env.WGCF_WORKSPACE_INVENTORY_CALLER_ID ??
        env.WGCF_WORKSPACE_INTAKE_CALLER_ID ??
        "operator-orchestration-service",
      wgcfCallerSecret:
        env.WGCF_WORKSPACE_INVENTORY_CALLER_SECRET ??
        env.WGCF_WORKSPACE_INTAKE_CALLER_SECRET,
    },
    lifecycleTransition: {
      enabled: parseBoolean(env.OOS_LIFECYCLE_TRANSITION_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_LIFECYCLE_TRANSITION_STATE_ROOT,
      writerBindings: parseCallerOwnerBindings(
        env.OOS_LIFECYCLE_TRANSITION_WRITER_BINDINGS_JSON,
      ),
    },
    prototypeLanding: {
      enabled: parseBoolean(env.OOS_PROTOTYPE_LANDING_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PROTOTYPE_LANDING_STATE_ROOT,
      authorityRoot: env.OOS_PROTOTYPE_LANDING_AUTHORITY_ROOT,
      importedContentRoot: env.OOS_PROTOTYPE_LANDING_IMPORTED_CONTENT_ROOT,
      python: env.OOS_PROTOTYPE_LANDING_PYTHON ?? "python3",
      owner: env.OOS_PROTOTYPE_LANDING_GITHUB_OWNER,
      repositoryId: env.OOS_PROTOTYPE_LANDING_GITHUB_REPOSITORY_ID,
      tokenFile: env.OOS_PROTOTYPE_LANDING_TOKEN_FILE,
      wgcfBaseUrl: env.WGCF_PROTOTYPE_LANDING_BASE_URL,
      wgcfCallerId: env.WGCF_PROTOTYPE_LANDING_CALLER_ID ?? "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_PROTOTYPE_LANDING_CALLER_SECRET,
      wgcfImplementationRef: env.WGCF_PROTOTYPE_LANDING_IMPLEMENTATION_REF,
      wgcfServiceIdentityRef: env.WGCF_PROTOTYPE_LANDING_SERVICE_IDENTITY_REF,
    },
    proposalTargetApplication: {
      enabled: parseBoolean(env.OOS_PROPOSAL_TARGET_APPLICATION_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PROPOSAL_TARGET_APPLICATION_STATE_ROOT,
      authorityRoot: env.OOS_PROPOSAL_TARGET_APPLICATION_AUTHORITY_ROOT,
      python: env.OOS_PROPOSAL_TARGET_APPLICATION_PYTHON ?? "python3",
      owner: env.OOS_PROPOSAL_TARGET_APPLICATION_GITHUB_OWNER,
      repositoryId: env.OOS_PROPOSAL_TARGET_APPLICATION_GITHUB_REPOSITORY_ID,
      tokenFile: env.OOS_PROPOSAL_TARGET_APPLICATION_TOKEN_FILE,
    },
    modelOperations: {
      enabled: parseBoolean(env.OOS_MODEL_OPERATIONS_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_MODEL_OPERATIONS_STATE_ROOT?.trim() || undefined,
      platformBaseUrl: env.OOS_MODEL_OPERATIONS_PLATFORM_BASE_URL?.trim() || undefined,
      managementTokenFile: env.OOS_MODEL_OPERATIONS_MANAGEMENT_TOKEN_FILE?.trim() || undefined,
      operatorBindings: parseCallerOperatorBindings(
        env.OOS_MODEL_OPERATIONS_CALLER_OPERATOR_BINDINGS_JSON,
        "OOS_MODEL_OPERATIONS_CALLER_OPERATOR_BINDINGS_JSON",
      ),
    },
    modelProfileRequest: {
      lifecycleEnabled: parseBoolean(env.OOS_MODEL_PROFILE_LIFECYCLE_ENABLED),
      securityOperatorIds:parseCsv(env.OOS_MODEL_PROFILE_SECURITY_OPERATOR_IDS),
      preparationEnabled: parseBoolean(env.OOS_MODEL_PROFILE_REQUEST_PREPARATION_ENABLED),
      contextBaseUrl: env.CGG_MODEL_PROFILE_REQUEST_BASE_URL?.trim() || undefined,
      enabled: parseBoolean(env.OOS_MODEL_PROFILE_REQUEST_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_MODEL_PROFILE_REQUEST_STATE_ROOT?.trim() || undefined,
      operatorBindings: parseModelProfileOperatorBindings(
        env.OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON,
      ),
      fulfillmentCallerIds: parseCsv(
        env.OOS_MODEL_PROFILE_FULFILLMENT_CALLER_IDS,
      ),
    },
    productPublication: {
      enabled: parseBoolean(env.OOS_PRODUCT_PUBLICATION_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PRODUCT_PUBLICATION_STATE_ROOT?.trim() || undefined,
      securityDecisionUri:
        env.OOS_PRODUCT_PUBLICATION_SECURITY_DECISION_URI?.trim() || undefined,
      securityDecisionDigest:
        env.OOS_PRODUCT_PUBLICATION_SECURITY_DECISION_DIGEST?.trim() || undefined,
      securityDecisionRevision:
        env.OOS_PRODUCT_PUBLICATION_SECURITY_DECISION_REVISION?.trim() || undefined,
      operatorBindings: parseCallerOperatorBindings(
        env.OOS_PRODUCT_PUBLICATION_CALLER_OPERATOR_BINDINGS_JSON,
        "OOS_PRODUCT_PUBLICATION_CALLER_OPERATOR_BINDINGS_JSON",
      ),
      wgcfBaseUrl: env.WGCF_PRODUCT_PUBLICATION_BASE_URL,
      wgcfCallerId:
        env.WGCF_PRODUCT_PUBLICATION_CALLER_ID ??
        "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_PRODUCT_PUBLICATION_CALLER_SECRET,
      wgcfImplementationRef: env.WGCF_PRODUCT_PUBLICATION_IMPLEMENTATION_REF,
      wgcfServiceIdentityRef: env.WGCF_PRODUCT_PUBLICATION_SERVICE_IDENTITY_REF,
    },
    platformOperation: {
      enabled: parseBoolean(env.OOS_PLATFORM_OPERATION_ENABLED),
      productsEnabled: parseBoolean(env.OOS_GOVERNED_PRODUCTS_ENABLED),
      profilesEnabled: parseBoolean(env.OOS_DEV_INTEGRATION_PROFILES_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PLATFORM_OPERATION_STATE_ROOT?.trim() || undefined,
      operatorBindings: parseCallerOperatorBindings(
        env.OOS_PLATFORM_OPERATION_CALLER_OPERATOR_BINDINGS_JSON,
        "OOS_PLATFORM_OPERATION_CALLER_OPERATOR_BINDINGS_JSON",
      ),
      providerBaseUrl: env.OOS_PLATFORM_OPERATION_PROVIDER_BASE_URL?.trim() || "",
      providerCallerId:
        env.OOS_PLATFORM_OPERATION_PROVIDER_CALLER_ID?.trim() ||
        "operator-orchestration-service",
      providerCallerSecret:
        env.OOS_PLATFORM_OPERATION_PROVIDER_CALLER_SECRET ?? "",
      providerAllowHttp: parseBoolean(
        env.OOS_PLATFORM_OPERATION_PROVIDER_ALLOW_HTTP,
      ),
      securityDecisionUri:
        env.OOS_PLATFORM_OPERATION_SECURITY_DECISION_URI?.trim() || "",
      securityDecisionDigest:
        env.OOS_PLATFORM_OPERATION_SECURITY_DECISION_DIGEST?.trim() || "",
      securityDecisionRevision:
        env.OOS_PLATFORM_OPERATION_SECURITY_DECISION_REVISION?.trim() || "",
    },
    prototypeMaturity: {
      enabled: parseBoolean(env.OOS_PROTOTYPE_MATURITY_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PROTOTYPE_MATURITY_STATE_ROOT,
      authorityRoot: env.OOS_PROTOTYPE_MATURITY_AUTHORITY_ROOT,
      python: env.OOS_PROTOTYPE_MATURITY_PYTHON ?? "python3",
      owner: env.OOS_PROTOTYPE_MATURITY_GITHUB_OWNER,
      repositoryId: env.OOS_PROTOTYPE_MATURITY_GITHUB_REPOSITORY_ID,
      tokenFile: env.OOS_PROTOTYPE_MATURITY_TOKEN_FILE,
      wgcfBaseUrl: env.WGCF_PROTOTYPE_MATURITY_BASE_URL,
      wgcfCallerId:
        env.WGCF_PROTOTYPE_MATURITY_CALLER_ID ??
        "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_PROTOTYPE_MATURITY_CALLER_SECRET,
      wgcfImplementationRef: env.WGCF_PROTOTYPE_MATURITY_IMPLEMENTATION_REF,
      wgcfServiceIdentityRef: env.WGCF_PROTOTYPE_MATURITY_SERVICE_IDENTITY_REF,
    },
    prototypeClosure: {
      enabled: parseBoolean(env.OOS_PROTOTYPE_CLOSURE_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_PROTOTYPE_CLOSURE_STATE_ROOT,
      authorityRoot: env.OOS_PROTOTYPE_CLOSURE_AUTHORITY_ROOT,
      python: env.OOS_PROTOTYPE_CLOSURE_PYTHON ?? "python3",
      owner: env.OOS_PROTOTYPE_CLOSURE_GITHUB_OWNER,
      repositoryId: env.OOS_PROTOTYPE_CLOSURE_GITHUB_REPOSITORY_ID,
      tokenFile: env.OOS_PROTOTYPE_CLOSURE_TOKEN_FILE,
      platformEvidenceFile: env.OOS_PROTOTYPE_CLOSURE_PLATFORM_EVIDENCE_FILE,
      wgcfBaseUrl: env.WGCF_PROTOTYPE_CLOSURE_BASE_URL,
      wgcfCallerId: env.WGCF_PROTOTYPE_CLOSURE_CALLER_ID ?? "operator-orchestration-service",
      wgcfCallerSecret: env.WGCF_PROTOTYPE_CLOSURE_CALLER_SECRET,
      wgcfImplementationRef: env.WGCF_PROTOTYPE_CLOSURE_IMPLEMENTATION_REF,
      wgcfServiceIdentityRef: env.WGCF_PROTOTYPE_CLOSURE_SERVICE_IDENTITY_REF,
    },
    repositoryCustody: {
      enabled: parseBoolean(env.OOS_REPOSITORY_CUSTODY_ENABLED),
      profile: env.OOS_RUNTIME_PROFILE,
      stateRoot: env.OOS_REPOSITORY_CUSTODY_STATE_ROOT?.trim() || undefined,
      wgcfBaseUrl:
        env.WGCF_REPOSITORY_CUSTODY_BASE_URL ??
        env.WGCF_DELIVERY_ART_BASE_URL ??
        "",
      wgcfCallerId:
        env.WGCF_REPOSITORY_CUSTODY_CALLER_ID ??
        env.WGCF_DELIVERY_ART_CALLER_ID ??
        "operator-orchestration-service",
      wgcfCallerSecret:
        env.WGCF_REPOSITORY_CUSTODY_CALLER_SECRET ??
        env.WGCF_DELIVERY_ART_CALLER_SECRET ??
        "",
      providerApiBaseUrl:
        env.OOS_REPOSITORY_PROVIDER_API_BASE_URL ?? "https://api.github.com",
      providerReadInstallationToken:
        env.OOS_REPOSITORY_PROVIDER_INSTALLATION_TOKEN ?? "",
      providerReaderCredentialFile: env.OOS_REPOSITORY_PROVIDER_CREDENTIAL_FILE?.trim() || undefined,
      providerProvisioningTokenFile: env.OOS_REPOSITORY_PROVISIONING_TOKEN_FILE?.trim() || undefined,
      providerReadAccount:
        env.OOS_REPOSITORY_PROVIDER_ACCOUNT?.trim() || undefined,
      providerConnections: env.OOS_REPOSITORY_CONNECTIONS_JSON,
      providerConnectionsFile: env.OOS_REPOSITORY_CONNECTIONS_FILE?.trim() || undefined,
      providerProvisioningInstallationToken:
        env.OOS_REPOSITORY_PROVISIONING_INSTALLATION_TOKEN ?? "",
      providerSandbox: parseBoolean(env.OOS_REPOSITORY_PROVIDER_SANDBOX),
    },
    repositoryLifecycle: {
      profile: env.OOS_RUNTIME_PROFILE,
      enabled: parseBoolean(env.OOS_REPOSITORY_LIFECYCLE_ENABLED),
      historyEnabled: parseBoolean(env.OOS_REPOSITORY_LIFECYCLE_HISTORY_ENABLED),
      stateRoot: env.OOS_REPOSITORY_LIFECYCLE_STATE_ROOT?.trim() || undefined,
      wgcfBaseUrl:
        env.WGCF_REPOSITORY_LIFECYCLE_BASE_URL ??
        env.WGCF_DELIVERY_ART_BASE_URL ??
        "",
      wgcfCallerId:
        env.WGCF_REPOSITORY_LIFECYCLE_CALLER_ID ??
        env.WGCF_DELIVERY_ART_CALLER_ID ??
        "operator-orchestration-service",
      wgcfCallerSecret:
        env.WGCF_REPOSITORY_LIFECYCLE_CALLER_SECRET ??
        env.WGCF_DELIVERY_ART_CALLER_SECRET ??
        "",
      providerApiBaseUrl:
        env.OOS_REPOSITORY_PROVIDER_API_BASE_URL ?? "https://api.github.com",
      providerInstallationToken:
        env.OOS_REPOSITORY_LIFECYCLE_INSTALLATION_TOKEN ?? "",
      providerInstallationTokenFile: env.OOS_REPOSITORY_LIFECYCLE_TOKEN_FILE?.trim() || undefined,
      providerConnections: env.OOS_REPOSITORY_CONNECTIONS_JSON,
      providerConnectionsFile: env.OOS_REPOSITORY_CONNECTIONS_FILE?.trim() || undefined,
      providerSandbox: parseBoolean(env.OOS_REPOSITORY_PROVIDER_SANDBOX),
    },
    orchestration: {
      processRole: orchestrationProcessRole,
      runtimeEnabled: parseBoolean(env.OOS_ORCHESTRATION_RUNTIME_ENABLED),
      workerEnabled: parseBoolean(env.OOS_ORCHESTRATION_WORKER_ENABLED),
      executionAuthorized: parseBoolean(
        env.OOS_ORCHESTRATION_EXECUTION_AUTHORIZED,
      ),
      activationEvidence: {
        manifestPath:
          env.OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_PATH ?? "",
        manifestDigest:
          env.OOS_ORCHESTRATION_ACTIVATION_EVIDENCE_DIGEST ?? "",
      },
      controlledProof: {
        enabled: parseBoolean(
          env.OOS_ORCHESTRATION_CONTROLLED_PROOF_ENABLED,
        ),
        contextPath:
          env.OOS_ORCHESTRATION_CONTROLLED_PROOF_CONTEXT_PATH ?? "",
        contextDigest:
          env.OOS_ORCHESTRATION_CONTROLLED_PROOF_CONTEXT_DIGEST ?? "",
      },
      retirementEvidence: {
        manifestPath:
          env.OOS_ORCHESTRATION_RETIREMENT_EVIDENCE_PATH ?? "",
        manifestDigest:
          env.OOS_ORCHESTRATION_RETIREMENT_EVIDENCE_DIGEST ?? "",
      },
      retirementReceiptAttestation: {
        keyId:
          env.OOS_ORCHESTRATION_RETIREMENT_RECEIPT_KEY_ID ?? "",
        privateKeyPath:
          env.OOS_ORCHESTRATION_RETIREMENT_RECEIPT_PRIVATE_KEY_PATH ?? "",
        publicKeyPath:
          env.OOS_ORCHESTRATION_RETIREMENT_RECEIPT_PUBLIC_KEY_PATH ?? "",
      },
      temporal: {
        address: env.OOS_TEMPORAL_ADDRESS ?? DEFAULT_TEMPORAL_ADDRESS,
        namespace: env.OOS_TEMPORAL_NAMESPACE ?? DEFAULT_TEMPORAL_NAMESPACE,
        identity:
          env.OOS_TEMPORAL_IDENTITY ??
          defaultTemporalIdentity,
      },
    },
  };
}

export function getCallerAuthMode(config) {
  return config.callerAuth.sharedSecret ||
      Object.keys(config.callerAuth.callerSecrets ?? {}).length > 0
    ? "required"
    : "development-bypass";
}

export function getOpenProjectMissingConfig(config) {
  const missing = [];
  const target = config.openProject;

  if (!target.baseUrl) {
    missing.push("OPENPROJECT_BASE_URL");
  }

  if (!target.apiToken) {
    missing.push("OPENPROJECT_API_TOKEN");
  }

  if (!target.projectIdentifier) {
    missing.push("OPENPROJECT_PROJECT_IDENTIFIER");
  }

  if (!target.ideaTypeId) {
    missing.push("OPENPROJECT_IDEA_TYPE_ID");
  }

  if (!target.capturedStatusId) {
    missing.push("OPENPROJECT_CAPTURED_STATUS_ID");
  }

  if (!target.triagedStatusId) {
    missing.push("OPENPROJECT_TRIAGED_STATUS_ID");
  }

  if (!target.parkedStatusId) {
    missing.push("OPENPROJECT_PARKED_STATUS_ID");
  }

  if (!target.acceptedStatusId) {
    missing.push("OPENPROJECT_ACCEPTED_STATUS_ID");
  }

  if (!target.rejectedStatusId) {
    missing.push("OPENPROJECT_REJECTED_STATUS_ID");
  }

  if (!target.customFieldSourceSurfaceId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_SOURCE_SURFACE_ID");
  }

  if (!target.customFieldSourceReferenceId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_SOURCE_REFERENCE_ID");
  }

  return missing;
}

export function getIdeaEvaluationMissingConfig(config) {
  const missing = [];
  const target = config.openProject;

  if (!target.customFieldSuspectedOwnerId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_SUSPECTED_OWNER_ID");
  }

  if (!target.customFieldAffectedScopeId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_AFFECTED_SCOPE_ID");
  }

  if (!target.customFieldTrustBoundaryAreasId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_TRUST_BOUNDARY_AREAS_ID");
  }

  if (!target.customFieldTriageConfidenceId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_TRIAGE_CONFIDENCE_ID");
  }

  if (!target.customFieldAiAssistLaneId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_AI_ASSIST_LANE_ID");
  }

  if (!config.ideaEvaluation.ownerTokens.length) {
    missing.push("WORKSPACE_OWNER_TOKENS_JSON");
  }

  if (!config.ideaEvaluation.scopeTokens.length) {
    missing.push("WORKSPACE_SCOPE_TOKENS_JSON");
  }

  return missing;
}

export function getProposalWorkflowMissingConfig(config) {
  const missing = getOpenProjectMissingConfig(config);

  if (!config.openProject.customFieldProposalWorkflowStateId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_PROPOSAL_WORKFLOW_STATE_ID");
  }

  return [...new Set(missing)];
}

export function getAcceptedIdeaDeliveryMissingConfig(config) {
  const missing = [];
  const target = config.openProject;

  if (!target.deliveryProjectIdentifier) {
    missing.push("OPENPROJECT_DELIVERY_PROJECT_IDENTIFIER");
  }

  if (!target.deliveryTopLevelTypeId) {
    missing.push("OPENPROJECT_DELIVERY_TOP_LEVEL_TYPE_ID");
  }

  if (!target.deliveryNewStatusId) {
    missing.push("OPENPROJECT_DELIVERY_NEW_STATUS_ID");
  }

  if (!target.customFieldDeliveryRefId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_DELIVERY_REF_ID");
  }

  if (!target.deliveryCustomFieldOriginIdeaRefId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_ORIGIN_IDEA_REF_ID");
  }

  if (!target.deliveryCustomFieldPm2PhaseId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_PM2_PHASE_ID");
  }

  if (!target.deliveryCustomFieldTargetPiId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_TARGET_PI_ID");
  }

  return missing;
}

export function getAcceptedIdeaDeliveryCloseoutMissingConfig(config) {
  const missing = [];
  const target = config.openProject;

  if (!target.deliveryProjectIdentifier) {
    missing.push("OPENPROJECT_DELIVERY_PROJECT_IDENTIFIER");
  }

  if (!target.customFieldDeliveryRefId) {
    missing.push("OPENPROJECT_CUSTOM_FIELD_DELIVERY_REF_ID");
  }

  if (!target.deliveryCustomFieldOriginIdeaRefId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_ORIGIN_IDEA_REF_ID");
  }

  if (!target.implementedStatusId) {
    missing.push("OPENPROJECT_IMPLEMENTED_STATUS_ID");
  }

  return missing;
}

export function getDeliveryExecutionMissingConfig(config) {
  const missing = [];
  const target = config.openProject;

  if (!target.baseUrl) {
    missing.push("OPENPROJECT_BASE_URL");
  }

  if (!target.apiToken) {
    missing.push("OPENPROJECT_API_TOKEN");
  }

  if (!target.deliveryProjectIdentifier) {
    missing.push("OPENPROJECT_DELIVERY_PROJECT_IDENTIFIER");
  }

  return missing;
}

export function getDeliveryInitiativeMissingConfig(config) {
  const missing = getDeliveryExecutionMissingConfig(config);
  const target = config.openProject;

  if (!target.deliveryCustomFieldPm2PhaseId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_PM2_PHASE_ID");
  }

  if (!target.deliveryCustomFieldTargetPiId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_TARGET_PI_ID");
  }

  return [...new Set(missing)];
}

export function getDeliveryInitiativeGovernanceMissingConfig(config) {
  return getDeliveryInitiativeMissingConfig(config);
}

export function getDeliveryPlanApplyMissingConfig(config) {
  return getDeliveryInitiativeMissingConfig(config);
}

export function getDeliveryWorkItemCreateMissingConfig(config) {
  return getDeliveryExecutionMissingConfig(config);
}

export function getDeliveryWorkItemMoveMissingConfig(config) {
  return getDeliveryExecutionMissingConfig(config);
}

export function getDeliveryWorkItemBlockerMissingConfig(config) {
  return getDeliveryExecutionMissingConfig(config);
}

export function getDeliveryWorkItemParkingMissingConfig(config) {
  return getDeliveryExecutionMissingConfig(config);
}

export function getDeliveryWorkItemDependencyMissingConfig(config) {
  return getDeliveryExecutionMissingConfig(config);
}

export function getDeliveryWorkItemUpdateMissingConfig(config) {
  const missing = getDeliveryExecutionMissingConfig(config);
  const target = config.openProject;

  if (!target.deliveryCustomFieldTargetPiId) {
    missing.push("OPENPROJECT_DELIVERY_CUSTOM_FIELD_TARGET_PI_ID");
  }

  return [...new Set(missing)];
}

export function getWgcfArtReadinessMissingConfig(config) {
  const missing = [];
  if (config.wgcf.artReadinessMode === "required" && !config.wgcf.artReadinessBaseUrl) {
    missing.push("WGCF_ART_READINESS_BASE_URL");
  }
  return missing;
}
