import { createIntakeReview } from "./delivery-ingress/intake-review.js";
import { intakeRoutes } from "./delivery-ingress/intake-routes.js";
import {journalReceipts} from "./proposal-workflow/overview.js";
import { summarizePrototypeOverview } from "./prototype-landing/overview.js";
import { createDeliveryHistoryReader } from "./delivery-history-reader.js";
import { executionPISelection } from "./delivery-execution-pi-source.js";
import { SavedWorkError } from "./saved-work/store.js";
import { MAX_PATCH_FILE_BYTES } from "./source-authoring/source-text-patch.js";
import { randomUUID } from "node:crypto";

import {
  CanonicalJsonError,
  parseCanonicalJson,
} from "./delivery-art/canonical-json.js";
import {
  DELIVERY_ART_MUTATION_OPERATIONS,
  DeliveryArtServiceError,
} from "./delivery-art/service.js";
import { deliveryArtLifecycleCapabilities } from "./delivery-art/lifecycle.js";
import {
  createMutationDraft,
  createReviewPacketDraft,
  finalizeReviewPacket,
  listMutationOperations,
  validateMutationDraft,
  validateReviewPacket,
  validateReviewPacketReadiness,
} from "./art-workflow-artifacts.js";
import {
  assertCallerCanPerformDeliveryMutation,
  createWgcfMutationDraft,
} from "./wgcf-art-handshake.js";
import { HttpError, OpenProjectError } from "./errors.js";
import { ModelOwnerError } from "./model-operations/platform-client.js";
import {
  getDeliveryInitiativeGovernanceMissingConfig,
  getDeliveryPlanApplyMissingConfig,
  getAcceptedIdeaDeliveryCloseoutMissingConfig,
  getAcceptedIdeaDeliveryMissingConfig,
  getCallerAuthMode,
  getDeliveryExecutionMissingConfig,
  getDeliveryWorkItemBlockerMissingConfig,
  getDeliveryWorkItemParkingMissingConfig,
  getDeliveryWorkItemCreateMissingConfig,
  getDeliveryWorkItemDependencyMissingConfig,
  getDeliveryWorkItemMoveMissingConfig,
  getDeliveryWorkItemUpdateMissingConfig,
  getIdeaEvaluationMissingConfig,
  getOpenProjectMissingConfig,
  getProposalWorkflowMissingConfig,
} from "./config.js";
import { normalizeSourceIdentity } from "./idea-model.js";
import {
  listIdeaLifecycleStatuses,
  normalizeIdeaLifecycleStatus,
} from "./workflow-catalog.js";
import { OrchestrationContractError } from "./orchestration/contracts.js";
import { ControlledProofContractError } from "./orchestration/controlled-proof-contracts.js";
import { OrchestrationServiceError } from "./orchestration/service.js";
import { WorkDesignServiceError } from "./work-design/service.js";
import { RefinementServiceError } from "./refinement/service.js";
import { CatalogServiceError } from "./catalog/service.js";
import { DeliveryChangeServiceError } from "./delivery-change/service.js";
import { DeliveryCloseoutServiceError } from "./delivery-closeout/service.js";
import { DeliveryArtWorkSessionServiceError } from "./delivery-art/work-session-service.js";
import { DeliveryArtLifecycleContextError } from "./delivery-art/lifecycle-context.js";
import { DeliveryArtLifecycleContextUpstreamError } from "./delivery-art/lifecycle-context-client.js";
import { DeliveryArtSourceRealizationError } from "./delivery-art/source-realization.js";
import { DeliveryArtSourceExecutorError } from "./delivery-art/source-executor.js";
import {
  CONSOLE_SOURCE_PROJECTION_MEDIA_TYPE,
  ConsoleSourceAuthorityError,
  canonicalSourceProjectionRequested,
  createConsoleSourceProjection,
  sourceFreshnessState,
  sourceRevisionOf,
  sourceReadViewRef,
  sourceRevisionDigest,
  sourceTimestampOf,
} from "./console-source-authority.js";

const MAX_DELIVERY_ART_REQUEST_BODY_BYTES = 1_048_576 + 8_192;
const MAX_PROPOSAL_COMMAND_BODY_BYTES = 65_536;
const MAX_PROTOTYPE_DELIVERY_APPLICATION_BODY_BYTES = 262_144;
const MAX_WORK_DESIGN_REQUEST_BODY_BYTES = 200_000;
const MAX_REFINEMENT_REQUEST_BODY_BYTES = 262_144;
const MAX_CATALOG_REQUEST_BODY_BYTES = 131_072;
const MAX_DELIVERY_CHANGE_REQUEST_BODY_BYTES = 262_144;
const MAX_DELIVERY_CLOSEOUT_REQUEST_BODY_BYTES = 262_144;
const MAX_REPOSITORY_CUSTODY_REQUEST_BODY_BYTES = 65_536;
const MAX_REPOSITORY_LIFECYCLE_REQUEST_BODY_BYTES = 131_072;
const MAX_LIFECYCLE_TRANSITION_REQUEST_BODY_BYTES = 131_072;
const MAX_AGENT_CONSOLE_REQUEST_BODY_BYTES = 262_144;

function assertProposalWorkflowConfigured(config) {
  const missing = getProposalWorkflowMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "proposal_workflow_not_configured",
      `Proposal workflow persistence is not configured: ${missing.join(", ")}.`,
    );
  }
}

function sendJson(response, statusCode, body, {
  contentType = "application/json",
  vary = null,
  cacheControl = null,
} = {}) {
  response.writeHead(statusCode, {
    "Content-Type": contentType,
    ...(vary ? { Vary: vary } : {}),
    ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
  });
  response.end(JSON.stringify(body));
}

function sendSourceProjection(response, request, projection, sourceDescriptor) {
  if (!canonicalSourceProjectionRequested(request)) {
    sendJson(response, 200, projection);
    return;
  }

  const {
    eventSequence,
    freshnessState,
    recordRef,
    sourceOwner,
    sourceRef,
    sourceRevision,
    sourceTimestamp,
  } = typeof sourceDescriptor === "function"
    ? sourceDescriptor()
    : sourceDescriptor ?? {};
  const url = new URL(request.url, "http://localhost");
  const body = createConsoleSourceProjection({
    eventSequence,
    freshnessState: freshnessState ?? sourceFreshnessState(projection),
    projection,
    recordRef:
      recordRef ??
      projection?.record_ref ??
      projection?.source?.ref ??
      projection?.package_ref ??
      projection?.request_id,
    sourceOwner,
    sourceRef: sourceRef ?? `oos://${url.pathname.replace(/^\//, "")}`,
    sourceRevision: sourceRevision ?? sourceRevisionOf(projection),
    sourceTimestamp: sourceTimestamp ?? sourceTimestampOf(projection),
  });
  sendJson(response, 200, body, {
    contentType: `${CONSOLE_SOURCE_PROJECTION_MEDIA_TYPE}; version=1`,
    vary: "Accept",
  });
}

function openProjectErrorHttpStatus(error) {
  const operatorResolvableErrors = new Set([
    "duplicate_source_ref",
    "not_found",
    "update_conflict",
    "validation_failure",
  ]);

  if (
    operatorResolvableErrors.has(error.errorClass) &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    return error.statusCode;
  }

  return 502;
}

async function readJsonBody(
  request,
  { canonical = false, maxBytes = null } = {},
) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    totalBytes += Buffer.byteLength(chunk);
    if (maxBytes !== null && totalBytes > maxBytes) {
      throw new HttpError(
        413,
        "request_body_too_large",
        `Request body must not exceed ${maxBytes} bytes.`,
      );
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString("utf8");

  try {
    return canonical ? parseCanonicalJson(raw) : JSON.parse(raw);
  } catch (error) {
    throw new HttpError(
      400,
      "invalid_json",
      error instanceof CanonicalJsonError
        ? error.message
        : "Request body must be valid JSON.",
    );
  }
}

function readDeliveryArtJsonBody(request) {
  return readJsonBody(request, {
    canonical: true,
    maxBytes: MAX_DELIVERY_ART_REQUEST_BODY_BYTES,
  });
}

async function readWorkDesignJsonBody(request) {
  try {
    return await readJsonBody(request, {
      maxBytes: MAX_WORK_DESIGN_REQUEST_BODY_BYTES,
    });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new WorkDesignServiceError("request_invalid", error.message, {
      correlationId: createCorrelationId(request),
      statusCode: error.statusCode,
    });
  }
}

async function readRefinementJsonBody(request) {
  try {
    return await readJsonBody(request, { maxBytes: MAX_REFINEMENT_REQUEST_BODY_BYTES });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new RefinementServiceError("request_invalid", error.message, {
      correlationId: createCorrelationId(request),
      statusCode: error.statusCode,
    });
  }
}

async function readCatalogJsonBody(request) {
  try {
    return await readJsonBody(request, { maxBytes: MAX_CATALOG_REQUEST_BODY_BYTES });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new CatalogServiceError("request_invalid", error.message, {
      correlationId: createCorrelationId(request),
      statusCode: error.statusCode,
    });
  }
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be a non-empty string.`,
    );
  }
}

function assertObject(value, fieldName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be an object.`,
    );
  }
}

function normalizeStringArray(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be an array of strings.`,
    );
  }

  return value.map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new HttpError(
        400,
        "validation_failed",
        `${fieldName}[${index}] must be a non-empty string.`,
      );
    }

    return entry.trim();
  });
}

function validateEvaluationTokens(values, allowedValues, fieldName) {
  const unknown = values.filter((entry) => !allowedValues.includes(entry));
  if (unknown.length > 0) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} contains unsupported values: ${unknown.join(", ")}.`,
    );
  }
}

function parsePositiveInteger(value, fieldName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be an integer between ${min} and ${max}.`,
    );
  }

  return parsed;
}

function parseBooleanQuery(value, fieldName) {
  if (value === null) {
    return null;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  throw new HttpError(
    400,
    "validation_failed",
    `${fieldName} must be true or false when provided.`,
  );
}

function parseOptionalBooleanInput(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "boolean") {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be a boolean when provided.`,
    );
  }

  return value;
}

function currentIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

const DELIVERY_PLANNING_REPAIR_ACTIONS = new Set([
  "retarget",
  "decommit",
  "execution_posture_correction",
]);

function authenticateCaller(request, config) {
  const callerId = request.headers["x-oos-caller-id"];
  const callerSecret = request.headers["x-oos-caller-secret"];
  const callerSecrets = config.callerAuth.callerSecrets ?? {};

  if (!config.callerAuth.sharedSecret && Object.keys(callerSecrets).length === 0) {
    return {
      id:
        typeof callerId === "string" && callerId.trim()
          ? callerId.trim()
          : "development-bypass",
      authMode: getCallerAuthMode(config),
      credentialMode: "development-bypass",
    };
  }

  if (typeof callerId !== "string" || !callerId.trim()) {
    throw new HttpError(
      401,
      "caller_auth_required",
      "Caller id header is required.",
    );
  }

  const normalizedCallerId = callerId.trim();
  const callerSpecificSecret = callerSecrets[normalizedCallerId];
  const expectedSecret = callerSpecificSecret ?? config.callerAuth.sharedSecret;
  if (!expectedSecret || callerSecret !== expectedSecret) {
    throw new HttpError(
      401,
      "caller_auth_invalid",
      "Caller secret is invalid.",
    );
  }

  if (
    config.callerAuth.allowedIds.length > 0 &&
    !config.callerAuth.allowedIds.includes(normalizedCallerId)
  ) {
    throw new HttpError(
      403,
      "caller_not_allowed",
      "Caller id is not allowed.",
    );
  }

  return {
    id: normalizedCallerId,
    authMode: getCallerAuthMode(config),
    credentialMode: callerSpecificSecret ? "caller-specific" : "shared-secret",
  };
}

function assertDeliveryMutationAuthority(caller) {
  try {
    assertCallerCanPerformDeliveryMutation(caller.id);
  } catch (error) {
    throw new HttpError(
      403,
      "caller_recommendation_only",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function assertCallerIdentityBound(caller, capability) {
  if (caller.credentialMode !== "caller-specific") {
    throw new HttpError(
      403,
      "caller_identity_unbound",
      `${capability} requires credentials bound to the declared caller identity.`,
    );
  }
}

function deliveryWorkSessionOperatorId(request, config, caller) {
  const operatorId = request.headers["x-oos-operator-id"];
  const expected =
    config.deliveryArt.workSession.callerOperatorBindings[caller.id] ?? null;
  if (
    typeof operatorId !== "string" ||
    !operatorId.trim() ||
    !expected ||
    operatorId.trim() !== expected
  ) {
    throw new HttpError(
      403,
      "delivery_art_work_session_operator_binding_invalid",
      "Delivery work-session operator attribution is not admitted for this caller.",
    );
  }
  return operatorId.trim();
}

function deliveryArtifactOperatorId(
  request,
  config,
  caller,
  { artifactOperatorId = null } = {},
) {
  const value = request.headers["x-oos-operator-id"];
  const claimedOperatorId = typeof value === "string" && value.trim()
    ? value.trim()
    : null;
  const expectedOperatorId =
    config.deliveryArt.workSession.callerOperatorBindings[caller.id] ?? null;

  if (artifactOperatorId === caller.id && !claimedOperatorId) {
    return caller.id;
  }
  if (caller.id.startsWith("operator:") && !claimedOperatorId) {
    return caller.id;
  }
  const operatorId = artifactOperatorId ?? claimedOperatorId;
  if (
    !operatorId ||
    claimedOperatorId !== operatorId ||
    expectedOperatorId !== operatorId
  ) {
    throw new HttpError(
      403,
      "delivery_art_caller_operator_binding_invalid",
      "Delivery ART architecture authority is not bound to this caller and operator.",
    );
  }
  return operatorId;
}

function agentConsoleOperatorId(request) {
  const value = request.headers["x-oos-operator-id"];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(
      400,
      "agent_console_operator_required",
      "x-oos-operator-id is required for Agent Console operations.",
    );
  }
  return value.trim();
}

async function handleAgentConsole({
  action,
  agentConsoleService,
  config,
  request,
  response,
  sessionId = null,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Agent Console");
  if (!agentConsoleService) {
    throw new HttpError(
      503,
      "agent_console_not_active",
      "Agent Console orchestration is not activated.",
    );
  }
  const operatorId = agentConsoleOperatorId(request);
  if (action === "activity") {
    response.setHeader?.("Cache-Control", "no-store");
    const query = new URL(request.url, "http://oos.local").searchParams;
    if ([...query.keys()].some(key => !["limit", "cursor"].includes(key)) || [...new Set(query.keys())].some(key => query.getAll(key).length !== 1) || (query.has("limit") && !/^[1-9][0-9]?$/.test(query.get("limit")))) {
      throw new HttpError(400, "agent_console_activity_query_invalid", "Unsupported AI activity query.");
    }
    sendJson(response, 200, await agentConsoleService.listActivity({ callerId: caller.id, operatorId,
      limit: query.has("limit") ? Number(query.get("limit")) : 10, cursor: query.get("cursor") }));
    return;
  }
  if (action === "create") {
    sendJson(response, 201, await agentConsoleService.createSession({
      callerId: caller.id,
      input: await readJsonBody(request, {
        canonical: true,
        maxBytes: MAX_AGENT_CONSOLE_REQUEST_BODY_BYTES,
      }),
      operatorId,
    }));
    return;
  }
  if (action === "read") {
    sendJson(response, 200, await agentConsoleService.readSession({
      callerId: caller.id,
      operatorId,
      sessionId,
    }));
    return;
  }
  if (action === "invoke") {
    const controller = new AbortController();
    request.once?.("aborted", () => controller.abort());
    sendJson(response, 200, await agentConsoleService.invoke({
      callerId: caller.id,
      input: await readJsonBody(request, {
        canonical: true,
        maxBytes: MAX_AGENT_CONSOLE_REQUEST_BODY_BYTES,
      }),
      operatorId,
      sessionId,
      signal: controller.signal,
    }));
    return;
  }
  if (action === "execute-action") {
    sendJson(response, 200, await agentConsoleService.executeAction({
      callerId: caller.id,
      operatorId,
      request: await readJsonBody(request, {
        canonical: true,
        maxBytes: MAX_AGENT_CONSOLE_REQUEST_BODY_BYTES,
      }),
      sessionId,
    }));
    return;
  }
  const input = await readJsonBody(request, {
    canonical: true,
    maxBytes: 4096,
  });
  sendJson(response, 200, await agentConsoleService.closeSession({
    callerId: caller.id,
    closedAt: input.closed_at,
    expectedRevision: input.expected_revision,
    operatorId,
    sessionId,
  }));
}

function deliveryArtifactTargetRef(artifact) {
  const deliveryId = typeof artifact?.delivery_id === "string"
    ? artifact.delivery_id
    : "unknown";
  const artifactId = artifact?.artifact_id ?? artifact?.packet_id ?? "unknown";
  return `delivery-art://${deliveryId}/${artifactId}`;
}

function assertDeliveryArtifactMutationAuthority({
  artifact,
  audit,
  caller,
  correlationId,
  operation,
}) {
  try {
    assertDeliveryMutationAuthority(caller);
    if (caller.credentialMode !== "caller-specific") {
      throw new HttpError(
        403,
        "delivery_art_caller_identity_unbound",
        "Delivery ART v2 mutations require credentials bound to the declared caller identity.",
      );
    }
  } catch (error) {
    if (typeof audit?.emit === "function") {
      audit.emit({
        backend: {
          result: "denied",
          system: "operator-orchestration-service",
          target_ref: deliveryArtifactTargetRef(artifact),
        },
        caller: { id: caller.id },
        correlation_id: correlationId,
        error_class: error.code ?? "caller_recommendation_only",
        event_type: "delivery.artifact.mutation",
        operation,
        outcome: "blocked",
        status: "authority_denied",
      });
    }
    throw error;
  }
}

function createCorrelationId(request) {
  return typeof request.headers["x-correlation-id"] === "string" &&
    request.headers["x-correlation-id"].trim()
    ? request.headers["x-correlation-id"].trim()
    : randomUUID();
}

function normalizeIdeaSource(body) {
  if (typeof body.source === "string") {
    assertNonEmptyString(body.source, "source");
    assertObject(body.source_ref, "source_ref");

    return normalizeSourceIdentity(
      {
        surface: body.source.trim(),
      },
      body.source_ref,
    );
  }

  assertObject(body.source, "source");
  assertNonEmptyString(body.source.surface, "source.surface");

  if (body.source.context_ref !== undefined) {
    assertObject(body.source.context_ref, "source.context_ref");
  }

  if (body.source.native_ref !== undefined) {
    assertObject(body.source.native_ref, "source.native_ref");
  }

  return normalizeSourceIdentity(body.source);
}

async function buildReadiness(config, openProjectClient, agentConsoleActive) {
  const failing = [];
  const checks = { agent_console: agentConsoleActive ? "active" : "inactive" };
  const missing = getOpenProjectMissingConfig(config);

  if (missing.length > 0) {
    failing.push(`openproject.config_missing:${missing.join(",")}`);
    checks.openproject = "config-missing";
    return {
      ready: false,
      failing,
      checks,
    };
  }

  try {
    const reachability = await openProjectClient.checkProjectReachability();
    checks.openproject = "reachable";
    checks.openproject_target = reachability.targetRef;
  } catch (error) {
    checks.openproject = "unreachable";
    failing.push(
      `openproject.${error instanceof OpenProjectError ? error.errorClass : "unexpected_error"}`,
    );
  }

  return {
    ready: failing.length === 0,
    failing,
    checks,
  };
}

async function handleCapture({
  request,
  response,
  config,
  ideaService,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request, { maxBytes: MAX_PROPOSAL_COMMAND_BODY_BYTES });
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertNonEmptyString(body.title, "title");
  const title = body.title.trim();
  if (Array.from(title).length > 120) {
    throw new HttpError(400, "validation_failed", "Proposal title must be 120 characters or fewer. Put details in the description.");
  }
  if (body.body !== undefined && (typeof body.body !== "string" || Array.from(body.body).length > 4096)) {
    throw new HttpError(400, "validation_failed", "Proposal description must be text of 4,096 characters or fewer.");
  }
  const source = normalizeIdeaSource(body);

  const result = await ideaService.captureIdea({
    body: body.body ?? "",
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    operator: {
      handle:
        typeof body.operator.handle === "string"
          ? body.operator.handle.trim()
          : "",
      id: body.operator.id.trim(),
    },
    source,
    title,
  });

  sendJson(response, 200, result);
}

async function handleWorkflowCatalog({
  config,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const result = await ideaService.listWorkflows({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
  });

  sendJson(response, 200, result);
}

async function handleWorkflowDescriptor({
  config,
  ideaService,
  request,
  response,
  workflowId,
}) {
  const caller = authenticateCaller(request, config);
  const descriptor = await ideaService.getWorkflowDescriptor({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    workflowId,
  });

  if (!descriptor) {
    throw new HttpError(404, "workflow_not_found", "Workflow descriptor not found.");
  }

  sendJson(response, 200, descriptor);
}

async function handleGetIdea({
  config,
  ideaService,
  request,
  response,
  ideaId,
}) {
  const caller = authenticateCaller(request, config);
  const record = await ideaService.getIdea({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    ideaId,
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

async function handleListIdeas({
  config,
  ideaService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const limit = parsePositiveInteger(url.searchParams.get("limit"), "limit", {
    max: 25,
  }) ?? 10;
  const offset = parsePositiveInteger(url.searchParams.get("offset"), "offset") ?? 1;
  const rawStatus = url.searchParams.get("status");
  let status = null;
  if (rawStatus !== null) {
    status = normalizeIdeaLifecycleStatus(rawStatus);
    if (!status) {
      throw new HttpError(
        400,
        "validation_failed",
        `status must be one of: ${listIdeaLifecycleStatuses().join(", ")}.`,
      );
    }
  }

  const records = await ideaService.listIdeas({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    limit,
    offset,
    status,
  });

  sendJson(response, 200, records);
}

async function handleIdeaLookup({
  config,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  const source = normalizeIdeaSource(body);
  const record = await ideaService.lookupIdea({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    source,
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

async function handleIdeaTriage({
  config,
  ideaId,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.summary, "input.summary");

  const record = await ideaService.triageIdea({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    ideaId,
    operator: {
      handle:
        typeof body.operator.handle === "string"
          ? body.operator.handle.trim()
          : "",
      id: body.operator.id.trim(),
    },
    summary: body.input.summary.trim(),
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

async function handleIdeaDecision({
  config,
  ideaId,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.status, "input.status");
  assertNonEmptyString(body.input.notes, "input.notes");

  const status = normalizeIdeaLifecycleStatus(body.input.status);
  if (!status || !["parked", "accepted", "rejected"].includes(status)) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.status must be one of: parked, accepted, rejected.",
    );
  }

  const record = await ideaService.decideIdea({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    ideaId,
    operator: {
      handle:
        typeof body.operator.handle === "string"
          ? body.operator.handle.trim()
          : "",
      id: body.operator.id.trim(),
    },
    notes: body.input.notes.trim(),
    status,
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

function intakeIdentity(request,config,caller,mutate=true) {
  assertCallerIdentityBound(caller,"Delivery Intake");
  if (mutate) assertDeliveryMutationAuthority(caller);
  const actor = config.deliveryArt?.workSession?.callerOperatorBindings?.[caller.id];
  const fromConsole = caller.id === "governance-operations-console";
  if (!actor || (fromConsole ? (request.headers["x-console-principal-ref"]!==actor ||
      !(Date.parse(request.headers["x-console-session-expires-at"]) > Date.now())) :
      request.headers["x-oos-operator-id"]!==actor)) {
    throw new HttpError(403,"intake_operator_required","Delivery Intake requires a verified operator.");
  }
  return {actor,callerId:caller.id,correlationId:createCorrelationId(request)};
}

async function submitIntake(request,response,config,intake,caller,route,input) {
  const identity = intakeIdentity(request,config,caller);
  const result = await intake.submit(route,{...input,callerId:caller.id},identity,request.headers["x-intake-previous"] ?? null);
  sendJson(response,202,result,{cacheControl:"no-store"});
}

async function handleIdeaConsume({
  config,
  ideaId,
  intake,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = [
    ...new Set([
      ...getOpenProjectMissingConfig(config),
      ...getAcceptedIdeaDeliveryMissingConfig(config),
    ]),
  ];
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "accepted_idea_delivery_not_configured",
      `Accepted idea delivery consumption is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertObject(body.input, "input");

  const targetPi =
    body.input.target_pi === undefined || body.input.target_pi === null
      ? null
      : (() => {
          if (typeof body.input.target_pi !== "string") {
            throw new HttpError(
              400,
              "validation_failed",
              "input.target_pi must be a string when provided.",
            );
          }
          const trimmed = body.input.target_pi.trim();
          return trimmed ? trimmed : null;
        })();
  const ownerRepo =
    body.input.owner_repo === undefined
      ? null
      : (() => {
          assertNonEmptyString(body.input.owner_repo, "input.owner_repo");
          return body.input.owner_repo.trim();
        })();

  const identity = intakeIdentity(request,config,caller);
  if(body.operator.id!==identity.actor) throw new HttpError(403,"intake_operator_required","Use the bound operator.");
  if (targetPi && targetPi.length>128) throw new HttpError(400,"intake_invalid","Target PI is too long.");
  await submitIntake(request,response,config,intake,caller,"idea",{ideaId,
    operator:{id:identity.actor},ownerRepo,targetPi});
}

async function handleIdeaCloseout({
  config,
  ideaId,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = [
    ...new Set([
      ...getOpenProjectMissingConfig(config),
      ...getAcceptedIdeaDeliveryCloseoutMissingConfig(config),
    ]),
  ];
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "accepted_idea_delivery_closeout_not_configured",
      `Accepted idea delivery closeout is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.closeout_notes, "input.closeout_notes");

  const record = await ideaService.closeoutIdea({
    callerId: caller.id,
    closeoutNotes: body.input.closeout_notes.trim(),
    correlationId: createCorrelationId(request),
    ideaId,
    operator: {
      handle:
        typeof body.operator.handle === "string"
          ? body.operator.handle.trim()
          : "",
      id: body.operator.id.trim(),
    },
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

async function handleReconcileIdeaDeliveryCloseouts({
  config,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = [
    ...new Set([
      ...getOpenProjectMissingConfig(config),
      ...getAcceptedIdeaDeliveryCloseoutMissingConfig(config),
    ]),
  ];
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "accepted_idea_delivery_closeout_not_configured",
      `Accepted idea delivery closeout is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.operator, "operator");
  assertNonEmptyString(body.operator.id, "operator.id");
  assertObject(body.input, "input");
  const mode = body.input.mode ?? "dry-run";
  if (!new Set(["dry-run", "apply"]).has(mode)) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.mode must be dry-run or apply.",
    );
  }
  if (mode === "apply") {
    assertNonEmptyString(body.input.closeout_notes, "input.closeout_notes");
    assertNonEmptyString(
      body.input.expected_candidate_digest,
      "input.expected_candidate_digest",
    );
  }

  const record = await ideaService.reconcileIdeaDeliveryCloseouts({
    apply: mode === "apply",
    callerId: caller.id,
    closeoutNotes:
      typeof body.input.closeout_notes === "string"
        ? body.input.closeout_notes.trim()
        : "Historical Proposal closeout reconciled from exact completed Delivery backlink.",
    correlationId: createCorrelationId(request),
    expectedCandidateDigest:
      typeof body.input.expected_candidate_digest === "string"
        ? body.input.expected_candidate_digest.trim()
        : null,
    operator: {
      handle:
        typeof body.operator.handle === "string"
          ? body.operator.handle.trim()
          : "",
      id: body.operator.id.trim(),
    },
  });

  sendJson(response, 200, record);
}

async function handleIdeaEvaluation({
  config,
  ideaId,
  ideaService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getIdeaEvaluationMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "idea_evaluation_not_configured",
      `Idea evaluation metadata is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  const suspectedOwner =
    body.input.suspected_owner === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.suspected_owner, "input.suspected_owner");
          return body.input.suspected_owner.trim();
        })();
  const affectedScope = normalizeStringArray(
    body.input.affected_scope,
    "input.affected_scope",
  );
  const trustBoundaryAreas = normalizeStringArray(
    body.input.trust_boundary_areas,
    "input.trust_boundary_areas",
  );
  const confidence =
    body.input.confidence === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.confidence, "input.confidence");
          return body.input.confidence.trim().toLowerCase();
        })();
  const aiAssistLane =
    body.input.ai_assist_lane === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.ai_assist_lane, "input.ai_assist_lane");
          return body.input.ai_assist_lane.trim().toLowerCase();
        })();
  const notes =
    body.input.notes === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.notes, "input.notes");
          return body.input.notes.trim();
        })();

  if (
    suspectedOwner === undefined &&
    affectedScope === undefined &&
    trustBoundaryAreas === undefined &&
    confidence === undefined &&
    aiAssistLane === undefined &&
    notes === undefined
  ) {
    throw new HttpError(
      400,
      "validation_failed",
      "input must provide at least one evaluation field.",
    );
  }

  if (suspectedOwner) {
    validateEvaluationTokens(
      [suspectedOwner],
      config.ideaEvaluation.ownerTokens,
      "input.suspected_owner",
    );
  }

  if (affectedScope) {
    validateEvaluationTokens(
      affectedScope,
      config.ideaEvaluation.scopeTokens,
      "input.affected_scope",
    );
  }

  if (trustBoundaryAreas) {
    validateEvaluationTokens(
      trustBoundaryAreas,
      ["identity", "secrets", "delivery", "runtime", "ai"],
      "input.trust_boundary_areas",
    );
  }

  if (
    confidence !== undefined &&
    !["low", "medium", "high"].includes(confidence)
  ) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.confidence must be one of: low, medium, high.",
    );
  }

  if (
    aiAssistLane !== undefined &&
    !["none", "local", "governed", "exception"].includes(aiAssistLane)
  ) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.ai_assist_lane must be one of: none, local, governed, exception.",
    );
  }

  const record = await ideaService.recordIdeaEvaluation({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    evaluation: {
      affectedScope,
      aiAssistLane,
      confidence,
      notes,
      suspectedOwner,
      trustBoundaryAreas,
    },
    ideaId,
  });

  if (!record) {
    throw new HttpError(404, "idea_not_found", "Idea record not found.");
  }

  sendJson(response, 200, record);
}

async function handleProposalProjection({
  config,
  proposalId,
  proposalWorkflowService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertProposalWorkflowConfigured(config);
  const includeHistory = url.searchParams.get("include_history");
  if (includeHistory !== null && !["true", "false"].includes(includeHistory)) {
    throw new HttpError(400, "proposal_read_query_invalid", "include_history must be true or false.");
  }
  const projection = await proposalWorkflowService[includeHistory === "true" ? "getSnapshot" : "getProjection"]({
    snapshotPages: request.headers["x-proposal-history"] === "snapshot",
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    proposalId,
  });
  sendSourceProjection(response, request, projection, () => ({
    recordRef: includeHistory === "true" ? projection.projection.record_ref : projection.record_ref,
    ...(includeHistory === "true" ? {
      sourceRevision: sourceRevisionOf(projection.projection),
      sourceTimestamp: sourceTimestampOf(projection.projection),
      freshnessState: sourceFreshnessState(projection.projection),
    } : {}),
    sourceOwner: "workspace-proposals",
    sourceRef: sourceReadViewRef(url, { include_history: includeHistory === "true" }),
  }));
}

function assertLifecycleTransitionConfigured(service) {
  if (!service) {
    throw new HttpError(
      503,
      "lifecycle_transition_not_configured",
      "Lifecycle Transition journal is not configured for this runtime.",
    );
  }
}

function sendLifecycleTransitionProjection(response, request, projection) {
  const canonical = canonicalSourceProjectionRequested(request);
  sendJson(response, 200, projection, {
    contentType: canonical
      ? `${CONSOLE_SOURCE_PROJECTION_MEDIA_TYPE}; version=1`
      : "application/json",
    vary: "Accept",
  });
}

async function handleLifecycleTransitionCreate({
  config,
  lifecycleTransitionService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertLifecycleTransitionConfigured(lifecycleTransitionService);
  const result = await lifecycleTransitionService.create({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    request: await readJsonBody(request, {
      maxBytes: MAX_LIFECYCLE_TRANSITION_REQUEST_BODY_BYTES,
    }),
  });
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleLifecycleTransitionAppend({
  config,
  lifecycleTransitionService,
  request,
  response,
  transitionId,
}) {
  const caller = authenticateCaller(request, config);
  assertLifecycleTransitionConfigured(lifecycleTransitionService);
  const result = await lifecycleTransitionService.append({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    event: await readJsonBody(request, {
      maxBytes: MAX_LIFECYCLE_TRANSITION_REQUEST_BODY_BYTES,
    }),
    transitionId,
  });
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleLifecycleTransitionRead({
  config,
  lifecycleTransitionService,
  request,
  response,
  transitionId,
}) {
  const caller = authenticateCaller(request, config);
  assertLifecycleTransitionConfigured(lifecycleTransitionService);
  const result = await lifecycleTransitionService.get({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    transitionId,
  });
  sendLifecycleTransitionProjection(response, request, result);
}

async function handleLifecycleTransitionList({
  config,
  lifecycleTransitionService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertLifecycleTransitionConfigured(lifecycleTransitionService);
  // A conditional dashboard read is only meaningful for the unfiltered
  // register. Authenticate on every probe, including an unchanged journal.
  const version = url.searchParams.get("limit") === "100" &&
      [...url.searchParams.keys()].every(key => key === "limit" || key === "cursor")
    ? await lifecycleTransitionService.listVersion?.(caller.id) : null;
  if (version && !url.searchParams.has("cursor") && request.headers["x-transition-version"] === version) {
    response.writeHead(204, { "X-Transition-Version": version, "Cache-Control": "no-store" });
    response.end();
    return;
  }
  const result = await lifecycleTransitionService.list({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    cursor: url.searchParams.get("cursor"),
    filters: {
      routeId: url.searchParams.get("route_id"),
      sourceRecordId: url.searchParams.get("source_record_id"),
      state: url.searchParams.get("state"),
    },
    limit: url.searchParams.get("limit"),
  });
  if (version) {
    if (version !== await lifecycleTransitionService.listVersion(caller.id)) {
      sendJson(response, 409, { error: "Transitions changed. Refresh the list." });
      return;
    }
    response.setHeader("X-Transition-Version", version);
  }
  sendJson(response, 200, result, { cacheControl: "no-store" });
}

async function handleLifecycleTransitionHistory({
  config,
  lifecycleTransitionService,
  request,
  response,
  transitionId,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertLifecycleTransitionConfigured(lifecycleTransitionService);
  const result = await lifecycleTransitionService.history({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    cursor: url.searchParams.get("cursor"),
    limit: url.searchParams.get("limit"),
    transitionId,
  });
  sendJson(response, 200, result);
}

async function handleWorkflowActivityList({
  config,
  request,
  response,
  url,
  workflowActivityService,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Workflow activity reads");
  if (!workflowActivityService) {
    throw new HttpError(
      503,
      "workflow_activity_not_configured",
      "Workflow activity projection is not configured for this runtime.",
    );
  }
  const literal = request.headers["x-activity-contains"];
  const result = await workflowActivityService.list({
    ...(literal !== undefined ? { literal } : {}),
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    cursor: url.searchParams.get("cursor"),
    ...(url.searchParams.get("window") === "true" ? { window: true } : {}),
    ...(url.searchParams.get("summary") === "true" ? { summary: true } : {}),
    filters: {
      ...(url.searchParams.has("event_id") ? { eventId: url.searchParams.get("event_id") } : {}),
      ...Object.fromEntries(["start", "end"].filter(key => url.searchParams.has(key))
        .map(key => [key, url.searchParams.get(key)])),
      sourceId: url.searchParams.get("source_id"),
      category: url.searchParams.get("category"),
      outcome: url.searchParams.get("outcome"),
      subjectRef: url.searchParams.get("subject_ref"),
    },
    limit: url.searchParams.get("limit"),
  });
  sendJson(response, 200, result);
}

async function handleProposalCommand({
  config,
  proposalId,
  proposalWorkflowService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertProposalWorkflowConfigured(config);
  const command = await readJsonBody(request, {
    maxBytes: MAX_PROPOSAL_COMMAND_BODY_BYTES,
  });
  const result = await proposalWorkflowService.applyCommand({
    callerId: caller.id,
    command,
    correlationId: createCorrelationId(request),
    proposalId,
  });
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleProposalRepositoryResolution({ config, proposalId, proposalWorkflowService, request, response, check = false }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository gate resolution");
  if (caller.id !== "governance-operations-console") {
    throw new HttpError(403, "proposal_repository_resolution_caller_invalid", "Only the authenticated Console may resolve a Repository gate.");
  }
  assertProposalWorkflowConfigured(config);
  const input = await readJsonBody(request, { maxBytes: MAX_PROPOSAL_COMMAND_BODY_BYTES });
  if (check) {
    sendJson(response, 200, await proposalWorkflowService.checkRepositoryReadiness({
      callerId: caller.id, proposalId, correlationId: createCorrelationId(request), input,
    }));
    return;
  }
  const result = await proposalWorkflowService.resolveRepositoryGate({
    callerId: caller.id, proposalId, correlationId: createCorrelationId(request),
    resolution: input,
  });
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleProposalHandoffApplication({
  intake,
  config,
  proposalId,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertProposalWorkflowConfigured(config);
  const application = await readJsonBody(request, {
    maxBytes: MAX_PROPOSAL_COMMAND_BODY_BYTES,
  });
  await submitIntake(request,response,config,intake,caller,"proposal",{proposalId,application});
}

async function handleProposalEvent({
  config,
  eventId,
  proposalId,
  proposalWorkflowService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertProposalWorkflowConfigured(config);
  const event = await proposalWorkflowService.getEvent({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    eventId,
    proposalId,
  });
  sendJson(response, 200, event);
}

async function handleProposalHistory({
  config,
  proposalId,
  proposalWorkflowService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertProposalWorkflowConfigured(config);
  const history = await proposalWorkflowService.getHistory({
    snapshotPages: request.headers["x-proposal-history"] === "snapshot",
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    cursor: url.searchParams.get("cursor"),
    proposalId,
  });
  sendSourceProjection(response, request, history, () => ({
    recordRef: proposalRecordRef(proposalId),
    sourceOwner: "workspace-proposals",
    sourceRef: sourceReadViewRef(url, { cursor: url.searchParams.get("cursor") || "activity-page:1" }),
    sourceRevision: history.record_version,
    sourceTimestamp: history.events.at(-1)?.occurred_at,
  }));
}

function proposalRecordRef(proposalId) {
  const match = /^idea-([1-9][0-9]*)$/.exec(proposalId);
  return match
    ? `openproject://work_packages/${match[1]}`
    : `proposal://${proposalId}`;
}

async function handlePrototypeDeliveryApplicationCreate({
  intake,
  config,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const applicationRequest = await readJsonBody(request, {
    canonical: true,
    maxBytes: MAX_PROTOTYPE_DELIVERY_APPLICATION_BODY_BYTES,
  });
  await submitIntake(request,response,config,intake,caller,"prototype",{request:applicationRequest});
}

async function handlePrototypeDeliveryApplicationGet({
  applicationId,
  config,
  prototypeDeliveryApplicationService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const result = await prototypeDeliveryApplicationService.get({
    applicationId,
    callerId: caller.id,
    correlationId: createCorrelationId(request),
  });
  sendJson(response, 200, result);
}

async function handleDeliveryExecutionSummary({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery execution summary is not configured: ${missing.join(", ")}.`,
    );
  }

  const includeDone = parseBooleanQuery(
    url.searchParams.get("include_done"),
    "include_done",
  ) ?? true;
  const includeParked = parseBooleanQuery(
    url.searchParams.get("include_parked"),
    "include_parked",
  ) ?? false;

  const record = await deliveryService.getDeliveryExecutionSummary({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    includeDone,
    includeParked,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleListDeliveryInitiatives({
  config,
  deliveryService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery initiative reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const includeDone = parseBooleanQuery(
    url.searchParams.get("include_done"),
    "include_done",
  ) ?? true;
  const includeInactive = parseBooleanQuery(
    url.searchParams.get("include_inactive"),
    "include_inactive",
  ) ?? (url.searchParams.get("view")==="register");

  const view = url.searchParams.get("view");
  if (view !== null && !["console","operating","operating-summary","retained-summary","register","planning","register-summaries","execution-pi"].includes(view)) {
    throw new HttpError(400, "delivery_view_invalid", "Select a supported Delivery view.");
  }
  if (view === "execution-pi") {
    const selection = executionPISelection(url.searchParams);
    const record = await deliveryService.readDeliveryExecutionPI(selection);
    const { pi, after, limit, epicId, reviewPI } = selection;
    return sendSourceProjection(response, request, record, () => ({
      recordRef: epicId === null ? "openproject://projects/workspace-delivery-art/initiatives" : `openproject://work_packages/${epicId}`,
      sourceOwner: "workspace-delivery-art",
      sourceRef: sourceReadViewRef(url, { view, pi, after, limit, epic_id: epicId, review_pi: reviewPI }),
      sourceRevision: sourceRevisionDigest(record),
      sourceTimestamp: new Date().toISOString(),
    }));
  }
  if (["operating", "operating-summary", "retained-summary"].includes(view) && [...url.searchParams.keys()].some(key => key !== "view" || url.searchParams.getAll(key).length !== 1)) {
    throw new HttpError(400, "delivery_operating_scope_invalid", "Select the operating Delivery view.");
  }
  if (view === "operating-summary" || view === "retained-summary") {
    const record = await deliveryService[view === "operating-summary" ? "readDeliveryOperatingSummary" : "readDeliveryRetainedSummary"]({ callerId: caller.id });
    return sendSourceProjection(response, request, record, () => ({
      recordRef: "openproject://projects/workspace-delivery-art/initiatives",
      sourceOwner: "workspace-delivery-art",
      sourceRef: sourceReadViewRef(url, { view }),
      sourceRevision: sourceRevisionDigest(record),
      sourceTimestamp: new Date().toISOString(),
    }));
  }
  if (view === "register-summaries") {
    const search = (url.searchParams.get("q") ?? "").trim();
    const status = url.searchParams.get("status");
    if ([...url.searchParams.keys()].some(key => !["view", "q", "status", "cursor"].includes(key) || url.searchParams.getAll(key).length !== 1) ||
        search.length > 128 || status !== null && !["new", "ready", "in-progress", "blocked", "done", "parked", "retired"].includes(status)) {
      throw new HttpError(400, "delivery_register_selection_invalid", "Select a valid Delivery package search and status.");
    }
    const cursor = url.searchParams.get("cursor");
    const record = await deliveryService.listDeliveryRegisterSummaries({ callerId: caller.id, cursor, search, status });
    return sendSourceProjection(response, request, record, () => ({
      recordRef: "openproject://projects/workspace-delivery-art/initiatives",
      sourceOwner: "workspace-delivery-art",
      sourceRef: sourceReadViewRef(url, { view, q: search, status, cursor }),
      sourceRevision: sourceRevisionDigest(record),
      sourceTimestamp: new Date().toISOString(),
    }));
  }
  const planningPI = url.searchParams.get("pi");
  const planningFocus = url.searchParams.get("focus");
  const refreshPlanning = url.searchParams.get("fresh");
  if ([...url.searchParams.keys()].some(key => ["pi", "fresh", "focus"].includes(key)) && view !== "planning" ||
      view === "planning" && ([...url.searchParams.keys()].some(key => !["view", "pi", "fresh", "focus"].includes(key) || url.searchParams.getAll(key).length !== 1) ||
        planningPI !== null && (!/^PI-\d{4}-\d{2}$/.test(planningPI) || planningFocus !== null) ||
        planningFocus !== null && (!/^delivery-[1-9][0-9]*$/.test(planningFocus) || !Number.isSafeInteger(Number(planningFocus.slice(9)))) ||
        refreshPlanning !== null && refreshPlanning !== "1")) {
    throw new HttpError(400, "delivery_planning_selection_invalid", "Select the current PI Planning view.");
  }
  const scope = url.searchParams.get("scope") ?? "history";
  if (url.searchParams.has("scope") && (view !== "register" || !["current", "history"].includes(scope) ||
      (scope === "current" && url.searchParams.has("id")))) {
    throw new HttpError(400, "delivery_register_selection_invalid", "Select Current or History for a Delivery register page.");
  }
  if (view === "register" && (!includeDone || !includeInactive ||
      [...url.searchParams.keys()].some(key => !["view", "cursor", "id", "include_done", "include_inactive", "scope"].includes(key) || url.searchParams.getAll(key).length !== 1))) {
    throw new HttpError(400, "delivery_register_selection_invalid", "Select one Delivery root page.");
  }
  const record = await deliveryService[view === "register" ? "listDeliveryRegisterPage" : ["console", "operating", "planning"].includes(view) ? "listDeliveryConsoleOverview" : "listDeliveryInitiatives"]({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    includeDone,
    includeInactive,
    ...(view === "register" ? {cursor:url.searchParams.get("cursor"),deliveryId:url.searchParams.get("id"),scope} : {}),
    ...(view === "operating" ? { operatingOnly: true } : {}),
    ...(view === "planning" ? { planningOnly: true, planningPI, planningFocus, refreshPlanning: refreshPlanning === "1" } : {}),
  });

  sendSourceProjection(response, request, record, () => ({
    recordRef: "openproject://projects/workspace-delivery-art/initiatives",
    sourceOwner: "workspace-delivery-art",
    sourceRef: sourceReadViewRef(url, { include_done: view === "planning" || view === "operating" ? false : includeDone, include_inactive: view === "operating" ? true : includeInactive,
      view, pi: planningPI, focus: planningFocus }),
    sourceRevision: sourceRevisionDigest(record),
    sourceTimestamp: new Date().toISOString(),
  }));
}

async function handleDeliveryChangeProjection({
  config,
  deliveryChangeService,
  deliveryId,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const projection = await deliveryChangeService.getProjection({
    callerId: caller.id,
    deliveryId,
  });
  if (!projection) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }
  sendSourceProjection(response, request, projection, () => ({
    recordRef: projection.record_ref,
    sourceOwner: "workspace-delivery-art",
  }));
}

async function handleDeliveryChangeCommandRead({ config, deliveryChangeService, deliveryId, commandId, request, response }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery change command reads");
  if (caller.id !== "governance-operations-console") {
    throw new HttpError(403, "delivery_change_command_reader_forbidden", "Delivery change command reads require the authenticated Console caller.");
  }
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  sendJson(response, 200, await deliveryChangeService.readCommand({ commandId, deliveryId, operatorId }));
}

async function handleDeliveryChangeCommand({
  config,
  deliveryChangeService,
  deliveryId,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const command = await readJsonBody(request, {
    canonical: true,
    maxBytes: MAX_DELIVERY_CHANGE_REQUEST_BODY_BYTES,
  });
  if (command?.operation?.type === "carry_over_pi") {
    assertCallerIdentityBound(caller, "PI carryover");
    const operator = request.headers["x-console-principal-ref"];
    if (caller.id !== "governance-operations-console" ||
        typeof operator !== "string" || !operator ||
        operator !== config.deliveryArt.workSession.callerOperatorBindings[caller.id] ||
        operator !== command.operator?.id ||
        !(Date.parse(request.headers["x-console-session-expires-at"]) > Date.now())) {
      throw new HttpError(403, "delivery_pi_carryover_operator_unbound",
        "PI carryover requires the verified Console operator.");
    }
  }
  const result = await deliveryChangeService.applyCommand({
    callerId: caller.id,
    command,
    deliveryId,
  });
  if (!result) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleDeliveryCloseoutProjection({
  config,
  deliveryCloseoutService,
  deliveryId,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const projection = await deliveryCloseoutService.getProjection({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
  });
  if (!projection) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }
  sendSourceProjection(response, request, projection, () => ({
    recordRef: projection.record_ref,
    sourceOwner: "workspace-delivery-art",
    // getProjection has just read and validated canonical ART and history.
    // A not-ready closeout is fresh guidance, not unknown source freshness.
    freshnessState: "current",
  }));
}

async function handleDeliveryCloseoutCommand({
  config,
  deliveryCloseoutService,
  deliveryId,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const command = await readJsonBody(request, {
    canonical: true,
    maxBytes: MAX_DELIVERY_CLOSEOUT_REQUEST_BODY_BYTES,
  });
  const result = await deliveryCloseoutService.applyCommand({
    callerId: caller.id,
    command,
    deliveryId,
  });
  if (!result) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }
  sendJson(response, result.replayed ? 200 : 201, result);
}

async function handleDeliverySessionBootstrap({
  config,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery session bootstrap is not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliverySessionBootstrap({
    callerId: caller.id,
    callerAuthMode: caller.authMode,
    correlationId: createCorrelationId(request),
  });

  sendJson(response, 200, record);
}

async function handleDeliverySessionWorkflowHealth({
  config,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery workflow health is not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliverySessionWorkflowHealth({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
  });

  sendJson(response, 200, record);
}

async function handleDeliveryProjectQualityPack({
  config,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery project quality pack is not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryProjectQualityPack({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
  });

  sendJson(response, 200, record);
}

function normalizeOptionalStringInput(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  assertNonEmptyString(value, fieldName);
  return value.trim();
}

function normalizeStringArrayInput(value, fieldName) {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(
      400,
      "validation_failed",
      `${fieldName} must be an array of strings.`,
    );
  }

  return value.map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new HttpError(
        400,
        "validation_failed",
        `${fieldName}[${index}] must be a non-empty string.`,
      );
    }
    return entry.trim();
  });
}

async function handleCreateDeliveryMutationDraft({ config, request, response }) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.operation, "input.operation");

  let draft;
  try {
    draft = createMutationDraft({
      operation: body.input.operation.trim(),
      operator: {
        caller_id: caller.id,
      },
      targetId: normalizeOptionalStringInput(
        body.input.target_id,
        "input.target_id",
      ),
    });
  } catch (error) {
    throw new HttpError(
      400,
      "validation_failed",
      error instanceof Error ? error.message : String(error),
    );
  }

  sendJson(response, 200, {
    mutation_draft: draft,
    supported_operations: listMutationOperations(),
    workflow_id: "delivery-art-mutation-draft-create",
  });
}

async function handleValidateDeliveryMutationDraft({ config, request, response }) {
  authenticateCaller(request, config);
  const body = await readJsonBody(request);
  assertObject(body.mutation_draft, "mutation_draft");

  sendJson(response, 200, {
    validation: validateMutationDraft(body.mutation_draft),
    workflow_id: "delivery-art-mutation-draft-validate",
  });
}

async function handleCreateWgcfDeliveryMutationDraft({ config, request, response }) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  let result;
  try {
    result = createWgcfMutationDraft({
      input: body.input,
      operator: {
        caller_id: caller.id,
      },
    });
  } catch (error) {
    throw new HttpError(
      400,
      "validation_failed",
      error instanceof Error ? error.message : String(error),
    );
  }

  sendJson(response, 200, result);
}

async function handleGetDeliveryArtLifecycleCapabilities({
  config,
  request,
  response,
}) {
  authenticateCaller(request, config);
  sendJson(response, 200, {
    capabilities: deliveryArtLifecycleCapabilities(),
    workflow_id: "delivery-art-lifecycle-capabilities",
  });
}

function assertDeliveryArtWorkSessionService(service) {
  if (!service) {
    throw new DeliveryArtWorkSessionServiceError(
      "delivery_art_work_session_executor_unavailable",
      "The admitted Delivery source executor is unavailable.",
      { statusCode: 503 },
    );
  }
}

async function handleGetDeliveryArtWorkSession({
  config,
  deliveryArtWorkSessionService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery work-session reads");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  const result = await deliveryArtWorkSessionService.read({
    callerId: caller.id,
    operatorId,
    workItemId,
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: `openproject://work_packages/${workItemId.replace(/^work-item-/, "")}`,
    sourceOwner: "workspace-delivery-art",
    // Status is an observation even before a session has a command revision.
    // Never invent or replace session_revision to construct its read envelope.
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp: new Date().toISOString(),
  }));
}

async function handleDeliveryArtWorkSessionCommandRead({ config, deliveryArtWorkSessionService, commandId, workItemId, request, response }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery work-session command reads");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  const read = { callerId: caller.id, commandId, operatorId, workItemId };
  const result = typeof deliveryArtWorkSessionService.readCommandWithRecovery === "function"
    ? await deliveryArtWorkSessionService.readCommandWithRecovery(read)
    : deliveryArtWorkSessionService.readCommand(read);
  sendJson(response, 200, result, { cacheControl: "no-store" });
}

async function handlePreflightDeliveryArtWorkSession({
  config,
  deliveryArtWorkSessionService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery work-session preflight");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  const body = await readDeliveryArtJsonBody(request);
  if (body.decision !== undefined && body.decision !== null) {
    assertObject(body.decision, "decision");
  }
  const result = await deliveryArtWorkSessionService.inspect({
    callerId: caller.id,
    ...(body.decision ? { decision: body.decision } : {}),
    operatorId,
    workItemId,
  });
  sendJson(response, 200, result);
}

async function handleDeliveryArtWorkSessionCommand({
  action,
  config,
  deliveryArtWorkSessionService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery work-session commands");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.command, "command");
  const respondAsync = request.headers.prefer === "respond-async";
  try {
    const result = await deliveryArtWorkSessionService.execute({
      action,
      callerId: caller.id,
      command: body.command,
      operatorId,
      workItemId,
      ...(respondAsync ? { onAccepted(acceptance) {
        if (response.destroyed) return;
        response.setHeader("Preference-Applied", "respond-async");
        sendJson(response, 202, acceptance, { cacheControl: "no-store" });
      } } : {}),
    });
    if (!response.headersSent && !response.destroyed) sendJson(response, 200, result);
  } catch (error) {
    // An accepted effect records its outcome through the owner command journal.
    if (!response.headersSent) throw error;
  }
}

async function handleDeliveryArtLifecycleContext({
  config,
  deliveryArtWorkSessionService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery lifecycle context");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.context, "context");
  const result = await deliveryArtWorkSessionService.projectContext({
    callerId: caller.id,
    operatorId,
    request: body.context,
    workItemId,
  });
  sendJson(response, 200, result);
}

async function handleDeliveryArtSourceRealization({
  action,
  config,
  deliveryArtWorkSessionService,
  request,
  response,
  workItemId,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Delivery source realization");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  assertDeliveryArtWorkSessionService(deliveryArtWorkSessionService);
  if (["read", "files", "draft"].includes(action)) {
    const requestedPaths = action === "files" ? sourceFileSelectors(url, ["line"]) : [];
    const lines = action === "files" ? url.searchParams.getAll("line") : [];
    if (lines.length && (lines.length !== 1 || requestedPaths.length !== 1 || !/^[1-9]\d{0,6}$/.test(lines[0]) || Number(lines[0]) > MAX_PATCH_FILE_BYTES)) {
      throw new HttpError(400, "source_file_selector_invalid", "Choose one file and a valid starting line.");
    }
    const startLine = lines.length ? Number(lines[0]) : undefined;
    const draftSelectors = action === "draft" ? [...url.searchParams.entries()] : [];
    const retained = draftSelectors.length === 1 && draftSelectors[0][0] === "retained" && draftSelectors[0][1] === "1";
    if (draftSelectors.length && !retained) {
      throw new HttpError(400, "delivery_art_source_draft_selector_invalid", "Select the current draft or its retained predecessor.");
    }
    const args = {
      callerId: caller.id,
      operatorId,
      workItemId,
    };
    const result = action === "read" ? await deliveryArtWorkSessionService.readRealization(args)
      : await deliveryArtWorkSessionService.readRealizationSource({ ...args, kind: action, requestedPaths, retained, startLine });
    sendSourceProjection(response, request, result, () => ({
      recordRef: `openproject://work_packages/${String(workItemId).replace(/^work-item-/, "")}/source-realization${action === "read" ? "" : `/${action}`}`,
      sourceOwner: "workspace-delivery-art",
      sourceRef: sourceReadViewRef(url, action === "files" ? { path: requestedPaths, ...(startLine === undefined ? {} : { line: lines }) } : retained ? { retained: ["1"] } : {}),
      sourceRevision: sourceRevisionDigest(result),
      sourceTimestamp: result.revision ?? new Date().toISOString(),
    }));
    return;
  }
  const body = await readDeliveryArtJsonBody(request);
  assertDeliveryMutationAuthority(caller);
  assertObject(body, "source realization request");
  if (["saveDraft", "assist"].includes(action) && Object.keys(body).some(key => key !== "realization")) {
    throw new HttpError(400, "delivery_art_source_draft_request_invalid", "A draft save accepts only its exact realization command, not caller-selected source authority.");
  }
  assertObject(body.realization, "realization");
  const controller = new AbortController();
  request.once?.("aborted", () => controller.abort());
  sendJson(response, 200, await deliveryArtWorkSessionService.executeRealization({
    action,
    callerId: caller.id,
    operatorId,
    request: body.realization,
    ...(body.source_intent_ref === undefined ? {} : { sourceIntentRef: body.source_intent_ref }),
    signal: controller.signal,
    workItemId,
  }));
}

function sourceFileSelectors(url, extraKeys = []) {
  if ([...url.searchParams.keys()].some(key => key !== "path" && !extraKeys.includes(key))) throw new HttpError(400, "source_file_selector_invalid", "Use only bounded relative source-file selectors.");
  const paths = url.searchParams.getAll("path");
  if (paths.length > 48 || new Set(paths).size !== paths.length || paths.some(value => !value || value.length > 240)) {
    throw new HttpError(400, "source_file_selector_invalid", "Select at most 48 distinct relative source files.");
  }
  return paths;
}

async function handleDraftDeliveryWorkStart({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.input, "input");
  const result = await deliveryArtArtifactService.draftWorkStart({
    callerId: caller.id,
    input: body.input,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-work-start-draft",
  });
}

async function handleCreateDeliveryReviewPacket({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.input, "input");

  if (body.input.schema_version === 2) {
    const result = await deliveryArtArtifactService.draftReviewPacket({
      callerId: caller.id,
      input: body.input,
    });
    sendJson(response, 200, {
      ...result,
      workflow_id: "delivery-art-review-packet-v2-draft",
    });
    return;
  }

  if (body.input.schema_version !== 1) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.schema_version must be 2 for the normal path or 1 for explicit compatibility authoring.",
    );
  }

  assertNonEmptyString(body.input.delivery_id, "input.delivery_id");

  let packet;
  try {
    packet = createReviewPacketDraft({
      coveredWorkItemIds: normalizeStringArrayInput(
        body.input.covered_work_item_ids,
        "input.covered_work_item_ids",
      ),
      deliveryId: body.input.delivery_id.trim(),
      operator: {
        caller_id: caller.id,
      },
      repoRoots: [],
    });
  } catch (error) {
    throw new HttpError(
      400,
      "validation_failed",
      error instanceof Error ? error.message : String(error),
    );
  }

  sendJson(response, 200, {
    review_packet: packet,
    workflow_id: "delivery-art-review-packet-v1-compatibility-draft",
  });
}

async function handleProjectDeliveryReviewEvidence({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.input, "input");
  const result = await deliveryArtArtifactService.projectReviewEvidence({
    callerId: caller.id,
    input: body.input,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-review-evidence-projection",
  });
}

async function handleDraftDeliveryReviewPacketFinalization({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.input, "input");
  const result = await deliveryArtArtifactService.draftReviewPacketFinalization({
    callerId: caller.id,
    input: body.input,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-review-packet-v2-finalization-draft",
  });
}

async function handleValidateDeliveryArtArtifact({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.artifact, "artifact");
  const validation = await deliveryArtArtifactService.validateArtifact({
    artifact: body.artifact,
  });
  sendJson(response, 200, {
    validation,
    workflow_id: "delivery-art-artifact-validate",
  });
}

async function handleResolveDeliveryArtArtifact({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.reference, "reference");
  const result = await deliveryArtArtifactService.resolveArtifact({
    reference: body.reference,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-artifact-resolve",
  });
}

async function handlePersistDeliveryArchitecturePacket({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.artifact, "artifact");
  const operatorId = deliveryArtifactOperatorId(request, config, caller, {
    artifactOperatorId: body.artifact.operator?.id ?? null,
  });
  const correlationId = createCorrelationId(request);
  assertDeliveryArtifactMutationAuthority({
    artifact: body.artifact,
    audit,
    caller,
    correlationId,
    operation: DELIVERY_ART_MUTATION_OPERATIONS.persistArchitecturePacket,
  });
  const result = await deliveryArtArtifactService.persistArchitecturePacket({
    artifact: body.artifact,
    callerId: caller.id,
    correlationId,
    operatorId,
    ...(body.expected_impact_revision === undefined ? {} : { expectedImpactRevision: body.expected_impact_revision }),
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-architecture-packet-persist",
  });
}

async function handleDraftDeliveryArchitecturePacket({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  assertCallerIdentityBound(caller, "Delivery ART architecture authoring");
  const operatorId = deliveryArtifactOperatorId(request, config, caller);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.input, "input");
  const result = await deliveryArtArtifactService.draftArchitecturePacket({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    input: body.input,
    operatorId,
    ...(body.include_session_impact === true ? { includeSessionImpact: true } : {}),
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-architecture-packet-draft",
  });
}

async function handleGetCurrentDeliveryArchitecturePacket({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  if (typeof body.delivery_id !== "string" || !body.delivery_id) {
    throw new DeliveryArtServiceError(
      "delivery_art_architecture_delivery_invalid",
      "delivery_id is required.",
      422,
    );
  }
  const result = await deliveryArtArtifactService.currentArchitecturePacket({
    deliveryId: body.delivery_id,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-architecture-packet-current",
  });
}

async function handleEvaluateDeliveryWorkStart({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.artifact, "artifact");
  const correlationId = createCorrelationId(request);
  assertDeliveryArtifactMutationAuthority({
    artifact: body.artifact,
    audit,
    caller,
    correlationId,
    operation: DELIVERY_ART_MUTATION_OPERATIONS.evaluateWorkStart,
  });
  const result = await deliveryArtArtifactService.evaluateWorkStart({
    artifact: body.artifact,
    callerId: caller.id,
    correlationId,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-work-start-evaluate",
  });
}

async function handleValidateDeliveryReviewPacket({
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.review_packet, "review_packet");

  if (body.review_packet.schema_version === 2) {
    const validation = await deliveryArtArtifactService.validateArtifact({
      artifact: body.review_packet,
    });
    sendJson(response, 200, {
      validation,
      workflow_id: "delivery-art-review-packet-v2-validate",
    });
    return;
  }

  sendJson(response, 200, {
    validation: validateReviewPacket(body.review_packet, {
      final: parseOptionalBooleanInput(body.final, "final") ?? false,
    }),
    workflow_id: "delivery-art-review-packet-validate",
  });
}

async function handleReadinessDeliveryReviewPacket({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.review_packet, "review_packet");

  if (body.review_packet.schema_version === 2) {
    const correlationId = createCorrelationId(request);
    assertDeliveryArtifactMutationAuthority({
      artifact: body.review_packet,
      audit,
      caller,
      correlationId,
      operation: DELIVERY_ART_MUTATION_OPERATIONS.markReviewPacketMergeReady,
    });
    const result = await deliveryArtArtifactService.markReviewPacketMergeReady({
      artifact: body.review_packet,
      callerId: caller.id,
      correlationId,
    });
    sendJson(response, 200, {
      ...result,
      workflow_id: "delivery-art-review-packet-v2-readiness",
    });
    return;
  }

  const validation = validateReviewPacketReadiness(body.review_packet);
  sendJson(response, validation.valid ? 200 : 422, {
    validation,
    workflow_id: "delivery-art-review-packet-readiness",
  });
}

async function handlePrepareDeliveryReviewPacketFinalization({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.review_packet, "review_packet");
  const correlationId = createCorrelationId(request);
  assertDeliveryArtifactMutationAuthority({
    artifact: body.review_packet,
    audit,
    caller,
    correlationId,
    operation: DELIVERY_ART_MUTATION_OPERATIONS.prepareReviewPacketFinalization,
  });
  const result = await deliveryArtArtifactService.prepareReviewPacketFinalization({
    artifact: body.review_packet,
    callerId: caller.id,
    correlationId,
  });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-review-packet-v2-prepare-finalization",
  });
}

async function handleIssueDeliveryReviewPacketOperatingReadiness({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.review_packet, "review_packet");
  const correlationId = createCorrelationId(request);
  assertDeliveryArtifactMutationAuthority({
    artifact: body.review_packet,
    audit,
    caller,
    correlationId,
    operation:
      DELIVERY_ART_MUTATION_OPERATIONS.issueReviewPacketOperatingReadiness,
  });
  const result =
    await deliveryArtArtifactService.issueReviewPacketOperatingReadiness({
      artifact: body.review_packet,
      callerId: caller.id,
      correlationId,
    });
  sendJson(response, 200, {
    ...result,
    workflow_id: "delivery-art-review-packet-v2-operating-readiness",
  });
}

async function handleFinalizeDeliveryReviewPacket({
  audit,
  config,
  deliveryArtArtifactService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readDeliveryArtJsonBody(request);
  assertObject(body.review_packet, "review_packet");

  if (body.review_packet.schema_version === 2) {
    assertObject(body.readiness_receipt_ref, "readiness_receipt_ref");
    const correlationId = createCorrelationId(request);
    assertDeliveryArtifactMutationAuthority({
      artifact: body.review_packet,
      audit,
      caller,
      correlationId,
      operation: DELIVERY_ART_MUTATION_OPERATIONS.finalizeReviewPacket,
    });
    const result = await deliveryArtArtifactService.finalizeReviewPacket({
      artifact: body.review_packet,
      callerId: caller.id,
      correlationId,
      readinessReceiptRef: body.readiness_receipt_ref,
    });
    sendJson(response, 200, {
      ...result,
      workflow_id: "delivery-art-review-packet-v2-finalize",
    });
    return;
  }

  const result = finalizeReviewPacket(body.review_packet);
  sendJson(response, result.validation.valid ? 200 : 422, result);
}

async function handleDeliveryPlanningSummary({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery planning reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const includeDone = parseBooleanQuery(
    url.searchParams.get("include_done"),
    "include_done",
  ) ?? false;
  const includeInactive = parseBooleanQuery(
    url.searchParams.get("include_inactive"),
    "include_inactive",
  ) ?? false;

  const record = await deliveryService.getDeliveryPlanningSummary({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    includeDone,
    includeInactive,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryPiObjectives({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery PI objective reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const targetPi = url.searchParams.get("target_pi");
  const normalizedTargetPi =
    targetPi === null || targetPi === ""
      ? null
      : (() => {
          assertNonEmptyString(targetPi, "target_pi");
          return targetPi.trim();
        })();

  const record = await deliveryService.getDeliveryPiObjectives({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    targetPi: normalizedTargetPi,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryCloseoutReadiness({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery closeout readiness is not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryCloseoutReadiness({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryInitiativeReviewPack({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery initiative review pack is not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryInitiativeReviewPack({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryInitiativeActiveSessionPacket({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery active-session packet reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryInitiativeActiveSessionPacket({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryInitiativeEvidencePacket({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery initiative evidence packet reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryInitiativeEvidencePacket({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemContinuationContext({
  config,
  deliveryService,
  includeCompletedChildEvidence,
  includeRecordedCompletion,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  if (includeCompletedChildEvidence || includeRecordedCompletion) {
    assertCallerIdentityBound(caller, "Delivery completion review details");
    deliveryWorkSessionOperatorId(request, config, caller);
  }
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery work-item continuation reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryWorkItemContinuationContext({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    ...(includeCompletedChildEvidence ? { includeCompletedChildEvidence: true } : {}),
    ...(includeRecordedCompletion ? { includeRecordedCompletion: true } : {}),
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemStatus({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery work-item status reads are not configured: ${missing.join(", ")}.`,
    );
  }
  const record = await deliveryService.getDeliveryWorkItemStatus({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    workItemId,
  });
  if (!record) {
    throw new HttpError(404, "delivery_work_item_not_found", "Delivery work item not found.");
  }
  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemEvidencePacket({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery work-item evidence packet reads are not configured: ${missing.join(", ")}.`,
    );
  }

  const record = await deliveryService.getDeliveryWorkItemEvidencePacket({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "delivery_work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleRecordDeliverySystemDemo({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery system demo recording is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.demo_summary, "input.demo_summary");
  assertNonEmptyString(body.input.demo_evidence, "input.demo_evidence");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const record = await deliveryService.recordDeliverySystemDemo({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    demoDate:
      normalizeOptionalString(body.input.demo_date, "input.demo_date") ?? currentIsoDate(),
    demoEvidence: body.input.demo_evidence.trim(),
    demoFollowUp: normalizeOptionalString(
      body.input.demo_follow_up,
      "input.demo_follow_up",
    ),
    demoOutcome:
      normalizeOptionalString(body.input.demo_outcome, "input.demo_outcome") ??
      "reviewed",
    demoSummary: body.input.demo_summary.trim(),
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleRecordDeliveryInspectAndAdapt({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery inspect-and-adapt recording is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.inspect_summary, "input.inspect_summary");
  assertNonEmptyString(body.input.action_items, "input.action_items");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const record = await deliveryService.recordDeliveryInspectAndAdapt({
    actionItems: body.input.action_items.trim(),
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    inspectDate:
      normalizeOptionalString(body.input.inspect_date, "input.inspect_date") ??
      currentIsoDate(),
    inspectFollowUp: normalizeOptionalString(
      body.input.inspect_follow_up,
      "input.inspect_follow_up",
    ),
    inspectSummary: body.input.inspect_summary.trim(),
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleRecordDeliveryPiReview({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery PI review recording is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  if (!Array.isArray(body.input.reviews)) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.reviews must be an array.",
    );
  }

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const reviews = body.input.reviews.map((review, index) => {
    assertObject(review, `input.reviews[${index}]`);
    assertNonEmptyString(
      review.review_outcome,
      `input.reviews[${index}].review_outcome`,
    );
    const targetWorkPackageId = parsePositiveInteger(
      review.target_work_package_id,
      `input.reviews[${index}].target_work_package_id`,
    );
    if (targetWorkPackageId === null) {
      throw new HttpError(
        400,
        "validation_failed",
        `input.reviews[${index}].target_work_package_id must be provided.`,
      );
    }

    const actualBusinessValue = parsePositiveInteger(
      review.actual_business_value,
      `input.reviews[${index}].actual_business_value`,
      { min: 0 },
    );
    if (actualBusinessValue === null) {
      throw new HttpError(
        400,
        "validation_failed",
        `input.reviews[${index}].actual_business_value must be provided.`,
      );
    }

    return {
      actualBusinessValue,
      reviewNote: normalizeOptionalString(
        review.review_note,
        `input.reviews[${index}].review_note`,
      ),
      reviewOutcome: review.review_outcome.trim(),
      targetWorkPackageId,
    };
  });

  const targetPi = normalizeOptionalString(body.input.target_pi, "input.target_pi") ?? null;
  const record = await deliveryService.recordDeliveryPiReview({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    deliveryId,
    piReviewDate:
      normalizeOptionalString(body.input.pi_review_date, "input.pi_review_date") ??
      currentIsoDate(),
    reviews,
    targetPi,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

function parseInitiativeCloseRequestInput(body) {
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.demo_outcome, "input.demo_outcome");
  assertNonEmptyString(body.input.demo_summary, "input.demo_summary");
  assertNonEmptyString(body.input.demo_evidence, "input.demo_evidence");
  assertNonEmptyString(body.input.inspect_summary, "input.inspect_summary");
  assertNonEmptyString(body.input.inspect_action_items, "input.inspect_action_items");

  const completionInput = parseCompletionRequestInput(body);

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  return {
    actionItems: body.input.inspect_action_items.trim(),
    changedSurfaces: completionInput.changedSurfaces,
    completionNote: completionInput.completionNote,
    completionSummary: completionInput.completionSummary,
    demoDate:
      normalizeOptionalString(body.input.demo_date, "input.demo_date") ??
      currentIsoDate(),
    demoEvidence: body.input.demo_evidence.trim(),
    demoFollowUp: normalizeOptionalString(
      body.input.demo_follow_up,
      "input.demo_follow_up",
    ),
    demoOutcome: body.input.demo_outcome.trim(),
    demoSummary: body.input.demo_summary.trim(),
    inspectDate:
      normalizeOptionalString(body.input.inspect_date, "input.inspect_date") ??
      currentIsoDate(),
    inspectFollowUp: normalizeOptionalString(
      body.input.inspect_follow_up,
      "input.inspect_follow_up",
    ),
    inspectSummary: body.input.inspect_summary.trim(),
    residualFollowUp: completionInput.residualFollowUp,
    testResultEvidence: completionInput.testResultEvidence,
    validationEvidence: completionInput.validationEvidence,
  };
}

async function handleCloseDeliveryInitiative({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery initiative closeout is not configured: ${missing.join(", ")}.`,
    );
  }

  const closeInput = parseInitiativeCloseRequestInput(await readJsonBody(request));
  const record = await deliveryService.closeDeliveryInitiative({
    actionItems: closeInput.actionItems,
    callerId: caller.id,
    changedSurfaces: closeInput.changedSurfaces,
    completionNote: closeInput.completionNote,
    completionSummary: closeInput.completionSummary,
    correlationId: createCorrelationId(request),
    deliveryId,
    demoDate: closeInput.demoDate,
    demoEvidence: closeInput.demoEvidence,
    demoFollowUp: closeInput.demoFollowUp,
    demoOutcome: closeInput.demoOutcome,
    demoSummary: closeInput.demoSummary,
    inspectDate: closeInput.inspectDate,
    inspectFollowUp: closeInput.inspectFollowUp,
    inspectSummary: closeInput.inspectSummary,
    residualFollowUp: closeInput.residualFollowUp,
    testResultEvidence: closeInput.testResultEvidence,
    validationEvidence: closeInput.validationEvidence,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleCompleteDeliveryWorkItem({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery work-item completion is not configured: ${missing.join(", ")}.`,
    );
  }

  const completionInput = parseCompletionRequestInput(await readJsonBody(request));

  const record = await deliveryService.completeDeliveryWorkItem({
    callerId: caller.id,
    changedSurfaces: completionInput.changedSurfaces,
    completionNote: completionInput.completionNote,
    completionSummary: completionInput.completionSummary,
    correlationId: createCorrelationId(request),
    residualFollowUp: completionInput.residualFollowUp,
    testResultArtifact: completionInput.testResultArtifact,
    testResultEvidence: completionInput.testResultEvidence,
    validationEvidence: completionInput.validationEvidence,
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

function parseCompletionRequestInput(body) {
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.completion_summary, "input.completion_summary");
  assertNonEmptyString(body.input.changed_surfaces, "input.changed_surfaces");
  assertNonEmptyString(body.input.test_result_evidence, "input.test_result_evidence");
  assertNonEmptyString(body.input.validation_evidence, "input.validation_evidence");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  let testResultArtifact = null;
  if (body.input.test_result_artifact !== undefined) {
    assertObject(body.input.test_result_artifact, "input.test_result_artifact");
    assertNonEmptyString(
      body.input.test_result_artifact.file_name,
      "input.test_result_artifact.file_name",
    );
    assertNonEmptyString(
      body.input.test_result_artifact.content_base64,
      "input.test_result_artifact.content_base64",
    );
    testResultArtifact = {
      contentBase64: body.input.test_result_artifact.content_base64.trim(),
      contentType:
        normalizeOptionalString(
          body.input.test_result_artifact.content_type,
          "input.test_result_artifact.content_type",
        ) ?? "text/plain",
      description:
        normalizeOptionalString(
          body.input.test_result_artifact.description,
          "input.test_result_artifact.description",
        ) ?? null,
      fileName: body.input.test_result_artifact.file_name.trim(),
    };
  }

  return {
    changedSurfaces: body.input.changed_surfaces.trim(),
    completionNote: normalizeOptionalString(
      body.input.completion_note,
      "input.completion_note",
    ),
    completionSummary: body.input.completion_summary.trim(),
    residualFollowUp: normalizeOptionalString(
      body.input.residual_follow_up,
      "input.residual_follow_up",
    ),
    testResultArtifact,
    testResultEvidence: body.input.test_result_evidence.trim(),
    validationEvidence: body.input.validation_evidence.trim(),
  };
}

async function handleCloseStaleOpenDeliveryWorkItem({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryExecutionMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_execution_not_configured",
      `Delivery stale-open closeout is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  const completionInput = parseCompletionRequestInput(body);
  assertNonEmptyString(
    body.input.stale_open_justification,
    "input.stale_open_justification",
  );

  const record = await deliveryService.closeStaleOpenDeliveryWorkItem({
    callerId: caller.id,
    changedSurfaces: completionInput.changedSurfaces,
    completionNote: completionInput.completionNote,
    completionSummary: completionInput.completionSummary,
    correlationId: createCorrelationId(request),
    residualFollowUp: completionInput.residualFollowUp,
    staleOpenJustification: body.input.stale_open_justification.trim(),
    testResultArtifact: completionInput.testResultArtifact,
    testResultEvidence: completionInput.testResultEvidence,
    validationEvidence: completionInput.validationEvidence,
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryInitiativeGovernance({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryInitiativeGovernanceMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_initiative_governance_not_configured",
      `Delivery initiative governance is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return null;
    }
    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const updates = {
    assignee_login: normalizeOptionalString(
      body.input.assignee_login,
      "input.assignee_login",
    ),
    architecture_anchor_ref: normalizeOptionalString(
      body.input.architecture_anchor_ref,
      "input.architecture_anchor_ref",
    ),
    business_objective: normalizeOptionalString(
      body.input.business_objective,
      "input.business_objective",
    ),
    description: normalizeOptionalString(body.input.description, "input.description"),
    inspect_and_adapt_actions: normalizeOptionalString(
      body.input.inspect_and_adapt_actions,
      "input.inspect_and_adapt_actions",
    ),
    initiative_family: normalizeOptionalString(
      body.input.initiative_family,
      "input.initiative_family",
    ),
    lineage_role: normalizeOptionalString(
      body.input.lineage_role,
      "input.lineage_role",
    ),
    nfr_category: normalizeOptionalString(body.input.nfr_category, "input.nfr_category"),
    owner_repo: normalizeOptionalString(body.input.owner_repo, "input.owner_repo"),
    pm2_phase: normalizeOptionalString(body.input.pm2_phase, "input.pm2_phase"),
    responsible_login: normalizeOptionalString(
      body.input.responsible_login,
      "input.responsible_login",
    ),
    required_upstream_ref: normalizeOptionalString(
      body.input.required_upstream_ref,
      "input.required_upstream_ref",
    ),
    sponsor: normalizeOptionalString(body.input.sponsor, "input.sponsor"),
    status: normalizeOptionalString(body.input.status, "input.status"),
    success_criteria: normalizeOptionalString(
      body.input.success_criteria,
      "input.success_criteria",
    ),
    system_demo_evidence: normalizeOptionalString(
      body.input.system_demo_evidence,
      "input.system_demo_evidence",
    ),
    target_pi: normalizeOptionalString(body.input.target_pi, "input.target_pi"),
  };

  if (Object.values(updates).every((value) => value === undefined)) {
    throw new HttpError(
      400,
      "validation_failed",
      "input must provide at least one initiative governance field.",
    );
  }

  const record = await deliveryService.updateDeliveryInitiative({
    architectureAnchorRef: updates.architecture_anchor_ref,
    assigneeLogin: updates.assignee_login,
    businessObjective: updates.business_objective,
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    description: updates.description,
    inspectAndAdaptActions: updates.inspect_and_adapt_actions,
    initiativeFamily: updates.initiative_family,
    lineageRole: updates.lineage_role,
    nfrCategory: updates.nfr_category,
    ownerRepo: updates.owner_repo,
    pm2Phase: updates.pm2_phase,
    recordId: deliveryId,
    responsibleLogin: updates.responsible_login,
    requiredUpstreamRef: updates.required_upstream_ref,
    sponsor: updates.sponsor,
    status: updates.status,
    successCriteria: updates.success_criteria,
    systemDemoEvidence: updates.system_demo_evidence,
    targetPi: updates.target_pi,
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryPlanApply({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryPlanApplyMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_plan_apply_not_configured",
      `Delivery plan application is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertObject(body.input.plan, "input.plan");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return null;
    }
    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const record = await deliveryService.applyDeliveryPlan({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    plan: body.input.plan,
    recordId: deliveryId,
    reconcileDecision: normalizeOptionalString(
      body.input.reconcile_decision,
      "input.reconcile_decision",
    ),
    reconcileMissing: normalizeOptionalString(
      body.input.reconcile_missing,
      "input.reconcile_missing",
    ),
    reconcileReason: normalizeOptionalString(
      body.input.reconcile_reason,
      "input.reconcile_reason",
    ),
    reconcileRetirementReason: normalizeOptionalString(
      body.input.reconcile_retirement_reason,
      "input.reconcile_retirement_reason",
    ),
    reconcileReviewDate: normalizeOptionalString(
      body.input.reconcile_review_date,
      "input.reconcile_review_date",
    ),
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleWorkDesignAssist({
  agentConsoleService,
  config,
  packageId,
  request,
  response,
  workDesignService,
}) {
  const caller = authenticateCaller(request, config);
  const recordAdvice = agentConsoleService?.recordsAdviceForCaller?.(caller.id) === true;
  if (recordAdvice) assertCallerIdentityBound(caller, "AI activity recording");
  const body = await readWorkDesignJsonBody(request);
  const waiting = new AbortController();
  const disconnected = () => { if (!response.writableFinished) waiting.abort(); };
  response.once("close", disconnected);
  try {
    const invoke = () => workDesignService.assist({ callerId: caller.id, packageId, request: body, signal: waiting.signal });
    const result = recordAdvice ? await agentConsoleService.trackAdvice({ callerId: caller.id,
      operatorId: body.operator?.id, source: "work-design", subjectRef: packageId,
      kind: body.task?.kind === "tree_advice" ? "work-design-tree" : "work-design-context", invoke }) : await invoke();
    if (!waiting.signal.aborted) sendJson(response, 200, result);
  } finally { response.removeListener("close", disconnected); }
}

async function handleWorkDesignProjection({
  config,
  packageId,
  request,
  response,
  sourceRef,
  workDesignService,
}) {
  const caller = authenticateCaller(request, config);
  if (!sourceRef) {
    throw new WorkDesignServiceError(
      "request_invalid",
      "source_ref query parameter is required.",
      { correlationId: createCorrelationId(request), statusCode: 400 },
    );
  }
  const result = await workDesignService.project({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    packageId,
    sourceRef,
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: result.source.ref,
    sourceOwner: "workspace-delivery-art",
    // The observation contains history and a projection time, not only its
    // input record. Preserve the input version in the domain body for writes.
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp: result.projected_at,
  }));
}

async function handleWorkDesignApply({
  config,
  packageId,
  request,
  response,
  workDesignService,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const body = await readWorkDesignJsonBody(request);
  const result = await workDesignService.apply({
    callerId: caller.id,
    packageId,
    request: body,
  });
  sendJson(response, 200, result);
}

async function handleRefinementProjection({
  config,
  packageId,
  refinementService,
  request,
  response,
  sourceRef,
}) {
  const caller = authenticateCaller(request, config);
  if (!sourceRef) {
    throw new RefinementServiceError(
      "request_invalid",
      "source_ref query parameter is required.",
      { correlationId: createCorrelationId(request) },
    );
  }
  const result = await refinementService.project({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    packageId,
    sourceRef,
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: result.packet.source.source_ref,
    sourceOwner: "workspace-delivery-art",
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp: result.projected_at,
  }));
}

async function handleRefinementAssist({
  agentConsoleService,
  config,
  packageId,
  refinementService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const recordAdvice = agentConsoleService?.recordsAdviceForCaller?.(caller.id) === true;
  if (recordAdvice) assertCallerIdentityBound(caller, "AI activity recording");
  const body = await readRefinementJsonBody(request);
  const invoke = () => refinementService.assist({ callerId: caller.id, packageId, request: body });
  const result = recordAdvice ? await agentConsoleService.trackAdvice({ callerId: caller.id,
    operatorId: body.operator?.id, source: "refinement", subjectRef: packageId,
    kind: "refinement-metadata", invoke }) : await invoke();
  sendJson(response, 200, result);
}

async function handleRefinementApply({
  config,
  packageId,
  refinementService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const result = await refinementService.apply({
    callerId: caller.id,
    packageId,
    request: await readRefinementJsonBody(request),
  });
  sendJson(response, 202, result);
}

async function handleRefinementRunProjection({
  config,
  packageId,
  refinementService,
  request,
  response,
  runId,
}) {
  const caller = authenticateCaller(request, config);
  const result = await refinementService.getRun({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    packageId,
    runId,
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: result.source?.source_ref ?? `delivery-package://${packageId}`,
    sourceOwner: "workspace-delivery-art",
    sourceRevision:
      result.source?.source_revision ?? result.source_revision ?? result.run_id,
    sourceTimestamp:
      result.updated_at ?? result.completed_at ?? result.started_at ?? result.created_at,
  }));
}

async function handleCatalogProjection({ catalogService, config, request, response }) {
  const caller = authenticateCaller(request, config);
  const result = await catalogService.project({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: "openproject://projects/workspace-delivery-art",
    sourceOwner: "workspace-delivery-art",
  }));
}

async function handleCatalogMembership({ membershipService, config, request, response, query = null }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Project membership management");
  assertDeliveryMutationAuthority(caller);
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  if (!membershipService) throw new HttpError(503, "membership_unavailable", "Project membership management is not configured.");
  if (query) {
    if (new Set(query.keys()).size !== [...query.keys()].length) throw new HttpError(400, "membership_query_invalid", "Repeated query fields are not supported.");
    sendJson(response, 200, await membershipService.project({ callerId: caller.id, operatorId, query: Object.fromEntries(query) }));
  } else {
    sendJson(response, 200, await membershipService.mutate({ callerId: caller.id, operatorId, command: await readJsonBody(request, { canonical: true, maxBytes: 8192 }) }));
  }
}

async function handleCatalogRepositoryReadiness({
  catalogService,
  config,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const correlationId = createCorrelationId(request);
  const result = await catalogService.prepareRepositoryReadiness({
    callerId: caller.id,
    correlationId,
    request: await readCatalogJsonBody(request),
  });
  sendJson(response, 200, result);
}

async function handleCatalogMutation({
  catalogItemId,
  catalogService,
  config,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const result = await catalogService.mutate({
    callerId: caller.id,
    catalogItemId,
    request: await readCatalogJsonBody(request),
  });
  sendJson(response, 200, result);
}

async function handleWorkspaceIntake({ action, config, workspaceIntakeService, request, response, requestId }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Workspace Intake");
  if (!workspaceIntakeService) throw new HttpError(503, "workspace_intake_not_active", "Workspace Intake is not activated.");
  if (action === "attest") {
    sendJson(response, 201, await workspaceIntakeService.attest({ callerId: caller.id, input: await readJsonBody(request, { canonical: true, maxBytes: 65536 }) }));
    return;
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "list") {
    const parameters = new URL(request.url, "http://localhost").searchParams;
    const keys = [...parameters.keys()];
    if (new Set(keys).size !== keys.length || keys.some(key => !["target_kind", "target_name", "custody_request_id", "source_class", "cursor"].includes(key))) {
      throw new HttpError(400, "workspace_intake_list_invalid", "Request list parameters are invalid.");
    }
    const result = await workspaceIntakeService.list({ callerId: caller.id, input: {
      target: { kind: parameters.get("target_kind"), name: parameters.get("target_name") },
      ...(parameters.has("custody_request_id") ? { custody_request_id: parameters.get("custody_request_id") } : {}),
      ...(parameters.has("source_class") ? { source_class: parameters.get("source_class") } : {}),
      ...(parameters.has("cursor") ? { cursor: parameters.get("cursor") } : {}),
    } });
    sendSourceProjection(response, request, result, () => ({
      recordRef: `oos://workspace-intake/requests?${parameters.toString()}`,
      sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
      sourceTimestamp: result.updated_at ?? new Date().toISOString(),
      eventSequence: result.revision,
    }));
  } else if (action === "prepare") {
    sendJson(response, 200, await workspaceIntakeService.prepare({ callerId: caller.id, input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }) }));
  } else if (action === "read") {
    const result = await workspaceIntakeService.project(requestId, { callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `oos://workspace-intake/requests/${requestId}`,
      sourceOwner: "operator-orchestration-service",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(response, 202, await workspaceIntakeService.submit({ callerId: caller.id, input: await readJsonBody(request, { canonical: true, maxBytes: 65536 }) }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) throw new HttpError(400, "workspace_intake_command_invalid", "Continue and cancel require an empty object.");
    sendJson(response, 200, await workspaceIntakeService.advance({ callerId: caller.id, requestId, action }));
  }
}

function workspaceInventoryJournalInput(request) {
  const parameters = new URL(request.url, "http://localhost").searchParams;
  const keys = [...parameters.keys()];
  if (new Set(keys).size !== keys.length || keys.some(key => !["target_kind", "target_name", "cursor"].includes(key))) {
    throw new HttpError(400, "workspace_inventory_list_invalid", "Request discovery parameters are invalid.");
  }
  return { target: { kind: parameters.get("target_kind"), name: parameters.get("target_name") },
    ...(parameters.has("cursor") ? { cursor: parameters.get("cursor") } : {}) };
}

async function handleWorkspaceInventory({ action, config, workspaceInventoryService, request, response, requestId }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Workspace Inventory promotion");
  if (!workspaceInventoryService) {
    throw new HttpError(503, "workspace_inventory_not_active", "Workspace Inventory promotion is not activated.");
  }
  if (action === "migration-prepare" || action === "migration-accept") {
    if (caller.id !== "governance-operations-console") {
      throw new HttpError(403, "instance_repository_migration_forbidden", "Repository transfer requires the authorized Console operator.");
    }
    const operator = deliveryWorkSessionOperatorId(request, config, caller);
    const migration = workspaceInventoryService.legacyMigration;
    if (!migration) throw new HttpError(503, "instance_repository_migration_unavailable", "Internal repository transfer is unavailable.");
    if (new URL(request.url, "http://localhost").search) throw new HttpError(400, "instance_repository_migration_invalid", "Select one exact repository transfer.");
    const result = action === "migration-prepare" ? await migration.prepare(requestId)
      : await migration.accept(requestId, await readJsonBody(request, { canonical: true, maxBytes: 16384 }), operator);
    sendJson(response, 200, result);
    return;
  }
  if (action === "instance-status") {
    if (caller.id !== "governance-operations-console") throw new HttpError(403, "instance_registry_reader_forbidden", "Private registration status requires the dedicated Console caller.");
    if (typeof workspaceInventoryService.instanceStatus !== "function") throw new HttpError(503, "instance_registry_unavailable", "The internal registration status protocol is unavailable.");
    const parameters = new URL(request.url, "http://localhost").searchParams;
    const names = parameters.getAll("name");
    if ([...parameters.keys()].some(key => key !== "name") || names.length < 1 || names.length > 25 || names.some(name => !/^[a-z0-9][a-z0-9._-]{0,185}$/.test(name)) ||
        [...new Set(names)].sort().join("\0") !== names.join("\0")) throw new HttpError(400, "instance_registry_query_invalid", "Select at most 25 exact ordered repository names.");
    const result = await workspaceInventoryService.instanceStatus({ callerId: caller.id, input: { names } });
    sendSourceProjection(response, request, result, () => ({ recordRef: `oos://workspace-inventory/repository-status?${parameters}`,
      sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at }));
    return;
  }
  if (action === "instance-registry") {
    if (caller.id !== "governance-operations-console") throw new HttpError(403, "instance_registry_reader_forbidden", "Installation-private registry metadata requires the dedicated Console caller.");
    if (typeof workspaceInventoryService.instanceRegistry !== "function") throw new HttpError(503, "instance_registry_unavailable", "The internal registry protocol is unavailable.");
    const parameters = new URL(request.url, "http://localhost").searchParams;
    const keys = [...parameters.keys()];
    if (new Set(keys).size !== keys.length || keys.some(key => !["after", "query", "scope", "limit"].includes(key))) {
      throw new HttpError(400, "instance_registry_query_invalid", "Select one bounded internal registry page.");
    }
    const result = await workspaceInventoryService.instanceRegistry({ callerId: caller.id, input: Object.fromEntries(parameters) });
    sendSourceProjection(response, request, result, () => ({
      recordRef: `oos://workspace-inventory/instance-records?${parameters.toString()}`,
      sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at,
    }));
    return;
  }
  if (action === "registry") {
    const result = await workspaceInventoryService.registry({ callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      recordRef: "repo://workspace-governance/contracts/inventory",
      sourceOwner: "workspace-governance",
      sourceRevision: result.authority_revision,
      sourceTimestamp: result.projected_at,
    }));
    return;
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "list") {
    const result = await workspaceInventoryService.list({ callerId: caller.id, input: workspaceInventoryJournalInput(request) });
    sendSourceProjection(response, request, result, () => ({
      recordRef: `oos://workspace-inventory/promotions?${new URL(request.url, "http://localhost").searchParams}`,
      sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
      sourceTimestamp: result.updated_at ?? new Date().toISOString(), eventSequence: result.revision,
    }));
  } else if (action === "prepare") {
    sendJson(response, 200, await workspaceInventoryService.prepare({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }),
    }));
  } else if (action === "read") {
    const result = await workspaceInventoryService.project(requestId, { callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `oos://workspace-inventory/promotions/${requestId}`,
      sourceOwner: "workspace-governance",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(response, 202, await workspaceInventoryService.submit({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 65536 }),
    }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) {
      throw new HttpError(400, "workspace_inventory_command_invalid", "Continue and cancel require an empty object.");
    }
    sendJson(response, 200, await workspaceInventoryService.advance({ callerId: caller.id, requestId, action }));
  }
}

async function handleWorkspaceInventoryLifecycle({ action, config, workspaceInventoryService, request, response, requestId }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Workspace Inventory lifecycle");
  const service = workspaceInventoryService?.lifecycle;
  if (!service) {
    throw new HttpError(503, "workspace_inventory_lifecycle_not_active", "Workspace Inventory lifecycle is not activated.");
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "list") {
    const result = await service.list({ callerId: caller.id, input: workspaceInventoryJournalInput(request) });
    sendSourceProjection(response, request, result, () => ({
      recordRef: `oos://workspace-inventory/lifecycle/requests?${new URL(request.url, "http://localhost").searchParams}`,
      sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
      sourceTimestamp: result.updated_at ?? new Date().toISOString(), eventSequence: result.revision,
    }));
  } else if (action === "prepare") {
    sendJson(response, 200, await service.prepare({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }),
    }));
  } else if (action === "read") {
    const result = await service.project(requestId, { callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `oos://workspace-inventory/lifecycle/requests/${requestId}`,
      sourceOwner: "workspace-governance",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(response, 202, await service.submit({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 65536 }),
    }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) {
      throw new HttpError(400, "workspace_inventory_lifecycle_command_invalid", "Continue and cancel require an empty object.");
    }
    sendJson(response, 200, await service.advance({ callerId: caller.id, requestId, action }));
  }
}

async function handleRepositoryOwnerBootstrap({ action, config, repositoryOwnerBootstrapService, request, response, requestId = null, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository owner bootstrap");
  assertDeliveryMutationAuthority(caller);
  if (!repositoryOwnerBootstrapService) throw new HttpError(503, "repository_owner_bootstrap_not_active", "Owner bootstrap awaits its exact reviewed composition; no fixture, credential or CLI fallback is substituted.");
  try {
  if (["list", "read", "draft"].includes(action)) {
    const query = [...url.searchParams.keys()];
    if ((action !== "list" && query.length) || new Set(query).size !== query.length || query.some(key => !["owner_repo", "limit", "cursor", "view"].includes(key))) {
      throw new HttpError(400, "repository_owner_bootstrap_query_invalid", "Use only the exact owner and bounded list limit.");
    }
    const args = action === "list" ? { callerId: caller.id, ownerRepo: url.searchParams.get("owner_repo"), limit: Number(url.searchParams.get("limit") ?? "25"), cursor: url.searchParams.get("cursor"), view: url.searchParams.get("view") }
      : { callerId: caller.id, requestId };
    const result = await repositoryOwnerBootstrapService[action](args);
    const times = action === "list" ? result.records.map(record => record.updated_at).sort() : [];
    sendSourceProjection(response, request, result, () => ({ sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
      sourceRef: sourceReadViewRef(url, action === "list" ? { owner_repo: args.ownerRepo, limit: args.limit, ...(args.cursor ? {cursor:args.cursor} : {}), ...(args.view ? {view:args.view} : {}) } : {}),
      sourceTimestamp: action === "list" ? times.at(-1) ?? new Date().toISOString() : result.revision ?? result.updated_at,
      recordRef: action === "list" ? `oos://repository-owner-bootstrap/${args.ownerRepo}` : `oos://repository-owner-bootstrap/requests/${requestId}${action === "draft" ? "/draft" : ""}` }));
    return;
  }
  const input = await readJsonBody(request, { canonical: true, maxBytes: action === "create" ? 73_728 : 65_536 });
  sendJson(response, action === "create" ? 201 : 200, await repositoryOwnerBootstrapService[action]({ callerId: caller.id, requestId, input }));
  } catch (error) {
    if (error instanceof DeliveryArtSourceExecutorError) throw new HttpError(error.statusCode, "repository_owner_bootstrap_upstream_rejected",
      "The isolated source owner did not complete this operation; inspect the same retained bootstrap request before retrying.",
      { owner_code: /^[a-z0-9_.:-]{1,128}$/.test(error.code ?? "") ? error.code : "owner_rejected", retryable: Number(error.statusCode) >= 500 });
    throw error;
  }
}

async function handlePrototypeSource({ action, config, prototypeAuthoringService, request, response, requestId = null, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Prototype source authoring");
  if (!prototypeAuthoringService) throw new HttpError(503, "prototype_source_authoring_not_active", "Prototype source authoring awaits its reviewed composition and activation; no fixture or CLI fallback is substituted.");
  try {
    if (["list", "read", "draft", "files"].includes(action)) {
      const args = action === "list" ? { callerId: caller.id, limit: Number(url.searchParams.get("limit") ?? "100") }
        : { callerId: caller.id, requestId, ...(action === "files" ? { requestedPaths: sourceFileSelectors(url) } : {}) };
      const result = await prototypeAuthoringService[action](args);
      const times = action === "list" ? result.requests.map(record => record.updated_at).sort() : [];
      sendSourceProjection(response, request, result, () => ({
        recordRef: action === "list" ? "oos://prototype-source-requests" : `oos://prototype-source-requests/${requestId}${["draft", "files"].includes(action) ? `/${action}` : ""}`,
        sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
        sourceRef: sourceReadViewRef(url, action === "list" ? { limit: args.limit } : action === "files" ? { path: args.requestedPaths } : {}),
        sourceTimestamp: action === "list" ? times.at(-1) ?? new Date().toISOString() : result.revision ?? result.updated_at ?? new Date().toISOString(),
      }));
      return;
    }
    assertDeliveryMutationAuthority(caller);
    const input = await readJsonBody(request, { canonical: true, maxBytes: ["saveDraft", "assist"].includes(action) ? 1024 * 1024 : 65_536 });
    sendJson(response, 200, await prototypeAuthoringService[action]({ callerId: caller.id, requestId, input }));
  } catch (error) {
    if (error instanceof DeliveryArtLifecycleContextUpstreamError || error instanceof DeliveryArtSourceRealizationError || error instanceof DeliveryArtSourceExecutorError) {
      throw new HttpError(error.statusCode, "prototype_source_authoring_upstream_rejected", "The existing context, isolated-source or governed-model owner did not complete this operation; inspect the same retained Prototype request before retrying.",
        { owner_code: /^[a-z0-9_.:-]{1,128}$/.test(error.code ?? "") ? error.code : "owner_rejected", retryable: Number(error.statusCode) >= 500 });
    }
    throw error;
  }
}

async function handleSavedProjectRuntime({ action, config, projectRuntime, request, requestId, workItemId, response, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Saved project runtime");
  const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
  if (!projectRuntime) {
    throw new HttpError(503, "project_runtime_unavailable", "The shared project runtime is not currently available.");
  }
  const identity = { callerId: caller.id, operatorId, ...(workItemId === undefined ? { requestId } : { workItemId }) };
  const projectRef = workItemId === undefined ? `oos://prototype-source-requests/${requestId}/project-runtime`
    : `oos://delivery-work-items/${workItemId}/work-session/project-runtime`;
  const publishRead = (result, recordRef, selectors) => sendSourceProjection(response, request, result, () => ({
    recordRef, sourceOwner: "operator-orchestration-service", sourceRef: sourceReadViewRef(url, selectors),
    sourceRevision: sourceRevisionDigest(result), sourceTimestamp: new Date().toISOString(),
  }));
  if (["settings", "inspectSettings", "instance"].includes(action)) {
    const allowedQuery = action === "settings" ? ["configuration_revision"]
      : action === "instance" ? ["include_reset_confirmation"] : [];
    if ([...url.searchParams.keys()].some(key => !allowedQuery.includes(key) || url.searchParams.getAll(key).length !== 1)) {
      throw new HttpError(400, "project_runtime_query_invalid", "Choose one recorded project settings revision.");
    }
    const configurationRevision = url.searchParams.get("configuration_revision") ?? undefined;
    const confirmation = url.searchParams.get("include_reset_confirmation");
    if (confirmation !== null && !["true", "false"].includes(confirmation)) {
      throw new HttpError(400, "project_runtime_query_invalid", "Choose whether to include Reset confirmation.");
    }
    const selectors = configurationRevision ? { configuration_revision: configurationRevision }
      : confirmation !== null ? { include_reset_confirmation: confirmation === "true" } : {};
    const result = await projectRuntime[action]({ ...identity, configurationRevision, includeResetConfirmation: confirmation === "true" });
    const suffix = action === "inspectSettings" ? "settings/inspection" : action;
    publishRead(result, `${projectRef}/${suffix}`, selectors);
    return;
  }
  if (["instances", "readInstanceOperation", "instanceLogs"].includes(action)) {
    const params = url.searchParams;
    const allowed = action === "instances" ? ["after", "limit"]
      : action === "instanceLogs" ? ["operation_id", "stream", "lines", "byte_limit"] : ["operation_id"];
    const integers = ["limit", "lines", "byte_limit"];
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1 ||
        integers.includes(key) && !/^[1-9][0-9]*$/.test(params.get(key)))) {
      throw new HttpError(400, "project_runtime_query_invalid", "Choose a valid instance or log selection.");
    }
    if (action === "instances") {
      const after = params.get("after");
      const limit = Number(params.get("limit") ?? 20);
      publishRead(await projectRuntime.instances({ ...identity, after, limit }),
        `${projectRef}/instances`, { after, limit });
      return;
    }
    const operationId = params.get("operation_id") ?? undefined;
    const commandId = decodeURIComponent(url.pathname.split("/").at(action === "instanceLogs" ? -2 : -1));
    const selection = { ...identity, commandId, operationId };
    if (action === "instanceLogs") {
      const stream = params.get("stream") ?? "primary";
      const lines = Number(params.get("lines") ?? 100);
      const byteLimit = Number(params.get("byte_limit") ?? 16_384);
      // Log text is for the authenticated user viewing it, outside source projections.
      sendJson(response, 200, await projectRuntime.instanceLogs({ ...selection, stream, lines, byteLimit }),
        { cacheControl: "no-store" });
      return;
    }
    publishRead(await projectRuntime.readInstanceOperation(selection), `${projectRef}/instance/commands/${commandId}`,
      operationId === undefined ? {} : { operation_id: operationId });
    return;
  }
  if (action === "overview") {
    if ([...url.searchParams.keys()].some(key => !["limit", "before"].includes(key) || url.searchParams.getAll(key).length !== 1)) {
      throw new HttpError(400, "project_runtime_query_invalid", "Choose a valid project history page.");
    }
    const selectors = { limit: Number(url.searchParams.get("limit") ?? 20),
      before: url.searchParams.has("before") ? Number(url.searchParams.get("before")) : null };
    publishRead(await projectRuntime.overview({ ...identity, ...selectors }), projectRef, selectors);
    return;
  }
  if (action !== "read") assertDeliveryMutationAuthority(caller);
  if (["saveSettings", "controlInstance"].includes(action)) {
    if (url.search) throw new HttpError(400, "project_runtime_query_invalid", "Use the selected project without query overrides.");
    const command = await readJsonBody(request, { canonical: true, maxBytes: 32_768 });
    sendJson(response, action === "saveSettings" ? 200 : 202, await projectRuntime[action]({ ...identity, command }));
    return;
  }
  if (action === "run") {
    const command = await readJsonBody(request, { canonical: true, maxBytes: 4096 });
    sendJson(response, 202, await projectRuntime.run({ ...identity, command }));
    return;
  }
  if (action === "reconcile") {
    const input = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!input || Object.keys(input).length) throw new HttpError(400, "project_runtime_command_invalid", "Use the original command without replacement input.");
  }
  const commandId = decodeURIComponent(url.pathname.split("/").at(-1));
  const result = await projectRuntime.reconcile({ ...identity, commandId }, action === "reconcile");
  if (action === "read") publishRead(result, `${projectRef}/commands/${commandId}`);
  else sendJson(response, 200, result);
}

async function handlePrototypeLanding({ action, config, prototypeLandingService, prototypeMaturityService, prototypeClosureService, request, response, requestId, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Prototype Landing");
  if (!prototypeLandingService) {
    throw new HttpError(503, "prototype_landing_not_active", "Prototype Landing is not activated.");
  }
  if (action === "records") {
    const params=url?.searchParams??new URLSearchParams();
    if([...params.keys()].some(key=>!["view","cursor","id"].includes(key)||params.getAll(key).length!==1)||params.has("view")&&!["register","overview"].includes(params.get("view"))||params.get("view")!=="register"&&(params.has("cursor")||params.has("id")))throw new HttpError(400,"prototype_register_page_invalid","Select one Prototype page or exact original.");
    const source = await prototypeLandingService.records(params.get("view")==="overview"?{overview:true}:params.get("view")==="register"?{cursor:params.get("cursor"),id:params.get("id")}:null);
    if(params.get("view")==="overview"){
      const result=await summarizePrototypeOverview(source,{callerId:caller.id,landing:prototypeLandingService,maturity:prototypeMaturityService});
      sendSourceProjection(response,request,result,()=>({recordRef:"repo://workspace-prototype-studio/prototypes",sourceRef:"repo://workspace-prototype-studio@main",sourceOwner:"workspace-prototype-studio",sourceRevision:sourceRevisionDigest(result),sourceTimestamp:new Date().toISOString()}));
      return;
    }
    const prototypeIds=source.page?.ids.map(id=>`prototype:${id}`);
    const workflows = {};
    const workflowSources = {};
    for (const [family, service] of Object.entries({ landing: prototypeLandingService, maturity: prototypeMaturityService, closure: prototypeClosureService })) {
      workflowSources[family] = typeof service?.list === "function" ? "available" : "unavailable";
      workflows[family] = typeof service?.list === "function" ? await service.list({ callerId: caller.id, ...(prototypeIds ? {prototypeIds,latestOnly:family!=="closure"} : {}) }) : [];
    }
    const result = { ...source, workflows, workflow_sources: workflowSources };
    if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) {
      throw new HttpError(503, "prototype_records_unavailable", "Canonical Prototype register exceeds its bounded projection limit.");
    }
    sendSourceProjection(response, request, result, () => ({
      recordRef: "repo://workspace-prototype-studio/prototypes",
      sourceRef: "repo://workspace-prototype-studio@main",
      sourceOwner: "workspace-prototype-studio",
      sourceRevision: sourceRevisionDigest(result),
      sourceTimestamp: new Date().toISOString(),
    }));
    return;
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "prepare") {
    sendJson(response, 200, await prototypeLandingService.prepare({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }),
    }));
  } else if (action === "read") {
    const result = await prototypeLandingService.project(requestId, { callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `prototype://${result.prototype_id}`,
      sourceOwner: "workspace-prototype-studio",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(response, 202, await prototypeLandingService.submit({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 262144 }),
    }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) {
      throw new HttpError(400, "prototype_landing_command_invalid", "Continue and cancel require an empty object.");
    }
    sendJson(response, 200, await prototypeLandingService.advance({ callerId: caller.id, requestId, action }));
  }
}

async function handleProposalTargetApplication({ action, applicationId, config, proposalTargetApplicationService, request, response }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Proposal target application");
  if (!proposalTargetApplicationService) throw new HttpError(503, "proposal_target_not_active", "Proposal target application is not activated.");
  assertDeliveryMutationAuthority(caller);
  if (action === "prepare") {
    sendJson(response, 200, await proposalTargetApplicationService.prepare({ callerId: caller.id, input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }) }));
  } else if (action === "submit") {
    sendJson(response, 202, await proposalTargetApplicationService.submit({ callerId: caller.id, input: await readJsonBody(request, { canonical: true, maxBytes: 65536 }) }));
  } else if (action === "read") {
    const query = new URL(request.url, "http://localhost").searchParams;
    if ([...query.keys()].some(key => key !== "check") || query.getAll("check").length > 1 ||
        query.has("check") && query.get("check") !== "proposal") {
      throw new HttpError(400, "proposal_target_command_invalid", "Choose one Proposal handoff check.");
    }
    const result = await proposalTargetApplicationService.project(applicationId, {
      callerId: caller.id, checkProposal: query.has("check"),
    });
    if (result.status === "not-started") {
      return sendSourceProjection(response, request, result, () => ({
        recordRef: "oos://proposal-target-applications/" + applicationId, sourceOwner: "operator-orchestration-service",
        eventSequence: 0, sourceRevision: sourceRevisionDigest(result),
      }));
    }
    sendSourceProjection(response, request, result, () => ({ eventSequence: result.revision, recordRef: `oos://proposal-target-applications/${applicationId}`, sourceOwner: "operator-orchestration-service", sourceRevision: `revision-${result.revision}`, sourceTimestamp: result.history.at(-1)?.at }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) throw new HttpError(400, "proposal_target_command_invalid", "Continue and cancel require an empty object.");
    sendJson(response, 200, await proposalTargetApplicationService.advance({ callerId: caller.id, applicationId, action }));
  }
}

function modelProfileOperatorId(request) {
  const value = request.headers["x-oos-operator-id"];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(
      400,
      "model_profile_request_operator_required",
      "x-oos-operator-id is required for model-profile request and review mutations.",
    );
  }
  return value.trim();
}

async function handleModelOperations({ action, config, modelOperationsService, request, requestId, response, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Model operations");
  if (!modelOperationsService) throw new HttpError(503, "model_operations_not_active", "Model operations have not been commissioned.");
  const operatorId = modelProfileOperatorId(request);
  const options = { callerId: caller.id, operatorId, requestId };
  try {
    let result;
    if (action === "registry") {
      if ([...url.searchParams.keys()].some(key => key !== "include_health") ||
          url.searchParams.getAll("include_health").length > 1 ||
          url.searchParams.has("include_health") && !["true", "false"].includes(url.searchParams.get("include_health"))) {
        throw new HttpError(400, "model_operations_invalid_input", "Select the optional provider-health projection once.");
      }
      result = await modelOperationsService.registry({ ...options, includeHealth: url.searchParams.get("include_health") === "true" });
    }
    else if (action === "configuration") {
      if (url.search || !/^(0|[1-9][0-9]*)$/.test(requestId)) {
        throw new HttpError(400, "model_operations_invalid_input", "Choose one retained revision.");
      }
      result = await modelOperationsService.configuration({ ...options, revision: Number(requestId) });
    }
    else if (action === "catalogue") result = await modelOperationsService.catalogue({ ...options, backendId: url.searchParams.get("backend_id"), model: url.searchParams.get("model") });
    else if (action === "list") {
      const query = url.searchParams;
      if ([...query.keys()].some(key => !["cursor", "limit", "q", "state", "view"].includes(key) || query.getAll(key).length > 1)) {
        throw new HttpError(400, "model_operations_invalid_input", "The operation history query is invalid.");
      }
      result = await modelOperationsService.list({
        view: query.get("view") ?? "full",
        ...options, cursor: query.get("cursor"),
        limit: query.has("limit") ? parsePositiveInteger(query.get("limit"), "limit", { max: 100 }) : 50,
        q: query.get("q") ?? "", state: query.get("state"),
      });
    }
    else if (action === "read") result = await modelOperationsService.get(options);
    else if (action === "connections") result = await modelOperationsService.connections(options);
    else if (action === "connectionOperation") result = await modelOperationsService.connectionOperation(options);
    else result = await modelOperationsService[action]({ ...options, input: await readJsonBody(request, { canonical: true, maxBytes: 65_536 }) });
    sendJson(response, action === "create" ? 202 : 200, result);
  } catch (error) {
    if (error instanceof ModelOwnerError) {
      throw new HttpError(error.status === 403 ? 503 : error.status, `model_operations_${error.code}`, "The Platform model owner is unavailable or rejected this request. Refresh its authoritative status.");
    }
    throw error;
  }
}

async function handleModelProfileRequest({
  action,
  config,
  modelProfileRequestService,
  request,
  requestId,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Model-profile request");
  if (!modelProfileRequestService) {
    throw new HttpError(
      503,
      "model_profile_request_not_active",
      "Model-profile request workflow is not activated.",
    );
  }
  if (action === "options") {
    sendJson(response,200,await modelProfileRequestService.options({callerId:caller.id,operatorId:modelProfileOperatorId(request)}));
  } else if (action === 'lifecycle-prepare' || action === 'lifecycle-submit' || action === 'lifecycle-revise') {
    const method=action==='lifecycle-prepare'?'prepareLifecycle':action==='lifecycle-revise'?'reviseLifecycle':'submitLifecycle';
    sendJson(response,action==='lifecycle-submit'?202:200,await modelProfileRequestService[method]({callerId:caller.id,operatorId:modelProfileOperatorId(request),input:await readJsonBody(request,{canonical:true,maxBytes:32768})}));
  } else if (action === 'lifecycle') {
    sendJson(response,200,await modelProfileRequestService.lifecycle({callerId:caller.id,requestId}));
  } else if (action === 'operation') {
    sendJson(response,200,await modelProfileRequestService.profileOperation({callerId:caller.id,operatorId:modelProfileOperatorId(request),requestId,input:request.method==='GET'?null:await readJsonBody(request,{canonical:true,maxBytes:4096})}));
  } else if (action === 'review-decision') {
    sendJson(response,200,await modelProfileRequestService.recordReview({callerId:caller.id,operatorId:modelProfileOperatorId(request),requestId,input:await readJsonBody(request,{canonical:true,maxBytes:65536})}));
  } else if (action === 'security-acceptance') {
    sendJson(response,200,request.method==='GET'?await modelProfileRequestService.securityStatus({callerId:caller.id,operatorId:modelProfileOperatorId(request),requestId}):await modelProfileRequestService.acceptSecurity({callerId:caller.id,operatorId:modelProfileOperatorId(request),requestId,input:await readJsonBody(request,{canonical:true,maxBytes:4096})}));
  } else if (action === 'decision') {
    sendJson(response,200,await modelProfileRequestService.decision({callerId:caller.id,requestId,digest:decodeURIComponent(url.pathname.split('/')[5])}));
  } else if (action === "submit-prepared") {
    sendJson(response,202,await modelProfileRequestService.submitPrepared({callerId:caller.id,operatorId:modelProfileOperatorId(request),input:await readJsonBody(request,{canonical:true,maxBytes:32768})}));
  } else if (action === "create") {
    sendJson(response, 201, await modelProfileRequestService.create({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 65_536 }),
      operatorId: modelProfileOperatorId(request),
    }));
  } else if (action === "list") {
    const query = url.searchParams;
    if ([...query.keys()].some(key => !["cursor", "limit", "view", "q", "review_state", "fulfillment_state"].includes(key) || query.getAll(key).length > 1)) {
      throw new HttpError(400, "model_profile_list_invalid", "The request history query is invalid.");
    }
    const cursor = url.searchParams.get("cursor");
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null
      ? 50
      : parsePositiveInteger(rawLimit, "limit", { max: 100 });
    sendJson(response, 200, await modelProfileRequestService.list({
      callerId: caller.id,
      cursor,
      limit,
      view: url.searchParams.get("view") ?? "full",
      q: query.get("q") ?? "",
      reviewState: query.get("review_state"),
      implementationState: query.get("fulfillment_state"),
    }));
  } else if (action === "read") {
    const result = await modelProfileRequestService.get({ callerId: caller.id, requestId });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `oos://model-profile-requests/${requestId}`,
      sourceOwner: "operator-orchestration-service",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.occurred_at,
    }));
  } else if (action === "command") {
    sendJson(response, 200, await modelProfileRequestService.command({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 65_536 }),
      operatorId: modelProfileOperatorId(request),
      requestId,
    }));
  } else {
    sendJson(response, 200, await modelProfileRequestService.fulfill({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 65_536 }),
      requestId,
    }));
  }
}

function productPublicationOperatorId(request) {
  const value = request.headers["x-oos-operator-id"];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(
      400,
      "product_publication_operator_required",
      "x-oos-operator-id is required for Product Publication requests.",
    );
  }
  return value.trim();
}

async function handleProductPublication({
  action,
  config,
  productPublicationService,
  productId,
  request,
  requestId,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Product Publication");
  if (!productPublicationService) {
    throw new HttpError(
      503,
      "product_publication_not_active",
      "Product Publication awaits Security review and Platform activation.",
    );
  }
  if (action === "prepare") {
    sendJson(response, 200, await productPublicationService.prepare({
      callerId: caller.id, operatorId: productPublicationOperatorId(request), productId,
    }));
    return;
  }
  if (action === "submit") {
    sendJson(response, 201, await productPublicationService.submit({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 262144 }),
      operatorId: productPublicationOperatorId(request),
    }));
    return;
  }
  const result = await productPublicationService.get({ callerId: caller.id, requestId });
  sendSourceProjection(response, request, result, () => ({
    eventSequence: result.revision,
    recordRef: result.owner_receipt.uri,
    sourceOwner: "operator-orchestration-service",
    sourceRevision: result.receipt_digest,
    sourceTimestamp: result.receipt.recorded_at,
  }));
}

async function handlePrototypeMaturity({
  action,
  config,
  prototypeMaturityService,
  request,
  response,
  requestId,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Prototype Maturity");
  if (!prototypeMaturityService) {
    throw new HttpError(
      503,
      "prototype_maturity_not_active",
      "Prototype Maturity is not activated.",
    );
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "prepare") {
    sendJson(
      response,
      200,
      await prototypeMaturityService.prepare({
        callerId: caller.id,
        input: await readJsonBody(request, { canonical: true, maxBytes: 4096 }),
      }),
    );
  } else if (action === "read") {
    const result = await prototypeMaturityService.project(requestId, {
      callerId: caller.id,
    });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `prototype://${result.prototype_id}`,
      sourceOwner: "workspace-prototype-studio",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(
      response,
      202,
      await prototypeMaturityService.submit({
        callerId: caller.id,
        input: await readJsonBody(request, {
          canonical: true,
          maxBytes: 262144,
        }),
      }),
    );
  } else if (action === "decide") {
    sendJson(
      response,
      200,
      await prototypeMaturityService.decide({
        callerId: caller.id,
        requestId,
        input: await readJsonBody(request, {
          canonical: true,
          maxBytes: 8192,
        }),
      }),
    );
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) {
      throw new HttpError(
        400,
        "prototype_maturity_command_invalid",
        "Continue and cancel require an empty object.",
      );
    }
    sendJson(
      response,
      200,
      await prototypeMaturityService.advance({
        callerId: caller.id,
        requestId,
        action,
      }),
    );
  }
}

async function handlePrototypeClosure({ action, config, prototypeClosureService, request, response, requestId }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Prototype Closure");
  if (!prototypeClosureService) {
    throw new HttpError(503, "prototype_closure_not_active", "Prototype Closure is not activated.");
  }
  assertDeliveryMutationAuthority(caller);
  if (action === "prepare") {
    sendJson(response, 200, await prototypeClosureService.prepare({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 2048 }),
    }));
  } else if (action === "read") {
    const result = await prototypeClosureService.project(requestId, { callerId: caller.id });
    sendSourceProjection(response, request, result, () => ({
      eventSequence: result.revision,
      recordRef: `prototype://${result.prototype_id}`,
      sourceOwner: "workspace-prototype-studio",
      sourceRevision: `revision-${result.revision}`,
      sourceTimestamp: result.history.at(-1)?.at,
    }));
  } else if (action === "submit") {
    sendJson(response, 202, await prototypeClosureService.submit({
      callerId: caller.id,
      input: await readJsonBody(request, { canonical: true, maxBytes: 131072 }),
    }));
  } else if (action === "decide") {
    sendJson(response, 200, await prototypeClosureService.decide({
      callerId: caller.id,
      requestId,
      input: await readJsonBody(request, { canonical: true, maxBytes: 2048 }),
    }));
  } else {
    const body = await readJsonBody(request, { canonical: true, maxBytes: 1024 });
    if (!body || Array.isArray(body) || Object.keys(body).length) {
      throw new HttpError(400, "prototype_closure_command_invalid", "Continue and cancel require an empty object.");
    }
    sendJson(response, 200, await prototypeClosureService.advance({ callerId: caller.id, requestId, action }));
  }
}

async function handlePrototypeClosureOwnerReadback({ config, service, request, response }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Prototype Closure owner readback");
  if (caller.id !== "workspace-governance-control-fabric") {
    throw new HttpError(403, "prototype_closure_owner_readback_caller_invalid",
      "Only WGCF may request Closure owner readback.");
  }
  if (!service) {
    throw new HttpError(503, "prototype_closure_owner_readback_not_active",
      "Prototype Closure owner readback is not activated.");
  }
  sendJson(response, 200, await service.read(await readJsonBody(request, { canonical: true, maxBytes: 4096 })));
}

function attachmentNoteOperator(request, caller) {
  const operator = request.headers["x-console-principal-ref"];
  if (caller.id !== "governance-operations-console" || typeof operator !== "string" ||
      !operator.trim() || operator !== operator.trim() || operator.length > 256 ||
      !(Date.parse(request.headers["x-console-session-expires-at"]) > Date.now())) {
    throw new HttpError(403, "repository_attachment_note_operator_required", "The attachment note requires a verified Console operator.");
  }
  return operator;
}

async function handleRepositoryCustodyCommand({
  config,
  repositoryCustodyService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository custody commands");
  const body = await readJsonBody(request, { canonical: true, maxBytes: MAX_REPOSITORY_CUSTODY_REQUEST_BODY_BYTES });
  const hasNote = Boolean(body && Object.hasOwn(body, "attachment_note"));
  if (hasNote && (Object.keys(body).sort().join(",") !== "attachment_note,request" || typeof body.attachment_note !== "string")) {
    throw new HttpError(400, "repository_attachment_note_request_invalid", "Provide only the approved attachment request and its original note.");
  }
  const result = await repositoryCustodyService.execute({
    callerId: caller.id,
    input: hasNote ? body.request : body,
    ...(hasNote ? { operatorId: attachmentNoteOperator(request, caller), attachmentNote: body.attachment_note } : {}),
  });
  sendJson(response, 200, result);
}

async function handleRepositoryAttachmentNote({ config, repositoryCustodyService, request, requestId, response, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository attachment note");
  const operatorId = attachmentNoteOperator(request, caller);
  const query = url.searchParams;
  if ([...query.keys()].sort().join(",") !== "proposal_id,provider_repository_id" ||
      !/^idea-[1-9][0-9]*$/.test(query.get("proposal_id") ?? "") ||
      !/^[1-9][0-9]*$/.test(query.get("provider_repository_id") ?? "")) {
    throw new HttpError(400, "repository_attachment_note_selector_invalid", "Select the exact Proposal and provider repository.");
  }
  response.setHeader("Cache-Control", "no-store");
  sendJson(response, 200, await repositoryCustodyService.attachmentNote({
    requestId, proposalId: query.get("proposal_id"), providerRepositoryId: query.get("provider_repository_id"), operatorId,
  }));
}

async function handleRepositoryCustodyProjection({
  config,
  repositoryCustodyService,
  request,
  requestId,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository custody reads");
  const result = await repositoryCustodyService.project(requestId, {
    callerId: caller.id,
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: `oos://repository-custody/requests/${requestId}`,
    sourceOwner: "operator-orchestration-service",
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp:
      result.receipt?.completed_at ?? result.request.requested_at,
  }));
}

async function handleRepositoryProviderLookup({config, repositoryCustodyService, request, response, url}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository provider lookup");
  if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_provider_lookup_caller_denied", "Repository identity lookup is limited to the operator Console.");
  if ([...url.searchParams.keys()].some(key => !["owner", "name"].includes(key)) ||
      url.searchParams.getAll("owner").length !== 1 || url.searchParams.getAll("name").length !== 1) {
    throw new HttpError(400, "repository_provider_lookup_invalid", "Provide one GitHub organization and repository name.");
  }
  const result = await repositoryCustodyService.lookup({owner:url.searchParams.get("owner"),name:url.searchParams.get("name")});
  sendJson(response, 200, result);
}

async function handleRepositoryCustodyList({ config, repositoryCustodyService, request, response, url }) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository custody reads");
  const selectors = ["cursor", "limit", "view", "provider_repository_id", "proposal_id"];
  if ([...url.searchParams.keys()].some((key) => !selectors.includes(key) || url.searchParams.getAll(key).length !== 1)) {
    throw new HttpError(400, "repository_custody_page_invalid", "Unsupported repository custody page filter.");
  }
  if (url.searchParams.get("view") === "register-rows") {
    if (caller.id !== "governance-operations-console") {
      throw new HttpError(403, "repository_register_forbidden", "Use the Console to read this register.");
    }
    if (url.searchParams.has("provider_repository_id") || url.searchParams.has("proposal_id")) {
      throw new HttpError(400, "repository_custody_page_invalid", "Select request history separately.");
    }
  }
  const result = await repositoryCustodyService.list({
    callerId: caller.id,
    cursor: url.searchParams.get("cursor"),
    limit: Number(url.searchParams.get("limit") ?? 25),
    ...(url.searchParams.has("view") ? { view: url.searchParams.get("view") } : {}),
    ...(url.searchParams.has("provider_repository_id") ? { providerRepositoryId: url.searchParams.get("provider_repository_id") } : {}),
    ...(url.searchParams.has("proposal_id") ? { proposalId: url.searchParams.get("proposal_id") } : {}),
  });
  sendSourceProjection(response, request, result, () => ({
    recordRef: "oos://repository-custody/requests",
    sourceOwner: "operator-orchestration-service",
    sourceRef: sourceReadViewRef(url, { cursor: url.searchParams.get("cursor"), limit: Number(url.searchParams.get("limit") ?? 25),
      view: url.searchParams.get("view") ?? "requests", provider_repository_id: url.searchParams.get("provider_repository_id"), proposal_id: url.searchParams.get("proposal_id") }),
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp: result.records.reduce(
      (latest, record) => {
        const timestamp = result.view === "register-rows" ? record.completed_at : record.receipt?.completed_at ?? record.request.requested_at;
        return timestamp > latest ? timestamp : latest;
      }, "",
    ) || new Date().toISOString(),
  }));
}

async function handleRepositoryLifecycleCommand({
  config,
  repositoryLifecycleService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository lifecycle commands");
  if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_lifecycle_caller_denied", "Use the Console to review changes.");
  const input = await readJsonBody(request, {canonical: true, maxBytes: MAX_REPOSITORY_LIFECYCLE_REQUEST_BODY_BYTES});
  if (!["archive-provider", "unarchive-provider"].includes(input?.action)) {
    throw new HttpError(400, "repository_lifecycle_target_invalid", "Manage workspace registration in Workspace Registry.");
  }
  const result = await repositoryLifecycleService.execute({callerId: caller.id, input});
  sendJson(response, 200, result);
}

async function handleRepositoryLifecycleProjection({
  config,
  repositoryLifecycleService,
  request,
  requestId,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository lifecycle reads");
  if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_lifecycle_caller_denied", "Use the Console to review history.");
  const result = await repositoryLifecycleService.project(requestId);
  sendSourceProjection(response, request, result, () => ({
    recordRef: `oos://repository-lifecycle/requests/${requestId}`,
    sourceOwner: "operator-orchestration-service",
    sourceRevision: sourceRevisionDigest(result),
    sourceTimestamp:
      result.receipt?.completed_at ?? result.request.requested_at,
  }));
}

async function handleRepositoryLifecycleAudit({
  config,
  provider,
  providerRepositoryId,
  repositoryLifecycleService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertCallerIdentityBound(caller, "Repository lifecycle audit reads");
  if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_lifecycle_caller_denied", "Use the Console to review history.");
  sendJson(response, 200, await repositoryLifecycleService.projectRepository({
    provider,
    provider_repository_id: providerRepositoryId,
  }));
}

function parseDeliveryPlanningRepairInput(input) {
  assertObject(input, "input");

  if (input.schema_version !== 1) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.schema_version must equal 1.",
    );
  }

  if (!Array.isArray(input.repairs) || input.repairs.length === 0) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.repairs must be a non-empty array.",
    );
  }

  return input.repairs.map((repair, index) => {
    assertObject(repair, `input.repairs[${index}]`);
    assertNonEmptyString(
      repair.action,
      `input.repairs[${index}].action`,
    );
    assertNonEmptyString(
      repair.target_work_item_id,
      `input.repairs[${index}].target_work_item_id`,
    );
    assertNonEmptyString(
      repair.reason,
      `input.repairs[${index}].reason`,
    );

    const action = repair.action.trim();
    if (!DELIVERY_PLANNING_REPAIR_ACTIONS.has(action)) {
      throw new HttpError(
        400,
        "validation_failed",
        `input.repairs[${index}].action must be one of ${Array.from(DELIVERY_PLANNING_REPAIR_ACTIONS).join(", ")}.`,
      );
    }

    const parsedUpdate = parseDeliveryWorkItemUpdateInput(repair);
    return {
      action,
      reason: repair.reason.trim(),
      targetWorkItemId: repair.target_work_item_id.trim(),
      ...parsedUpdate,
    };
  });
}

async function handleDeliveryPlanRepair({
  config,
  deliveryId,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryPlanApplyMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_plan_repair_not_configured",
      `Delivery planning repair is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  const record = await deliveryService.repairDeliveryPlan({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    recordId: deliveryId,
    repairs: parseDeliveryPlanningRepairInput(body.input),
  });

  if (!record) {
    throw new HttpError(404, "delivery_not_found", "Delivery initiative not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemUpdate({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemUpdateMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_update_not_configured",
      `Delivery work-item update is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  const input = parseDeliveryWorkItemUpdateInput(body.input);
  const preparation = body.input.pi_preparation;
  if (preparation !== undefined) {
    assertCallerIdentityBound(caller, "PI Objective preparation");
    deliveryWorkSessionOperatorId(request, config, caller);
    assertObject(preparation, "input.pi_preparation");
    const fields = ["expected_updated_at", "outcome", "why_this_pi", "success_signal"];
    const permitted = ["pi_preparation", "owner_repo", "delivery_team", "assignee_login", "responsible_login",
      "acceptance_criteria", "definition_of_ready", "definition_of_done"];
    if (Object.keys(body.input).some(key => !permitted.includes(key)) ||
        Object.keys(preparation).length !== fields.length ||
        fields.some(key => typeof preparation[key] !== "string" || !preparation[key].trim() || preparation[key].length > 4000) ||
        !Number.isFinite(Date.parse(preparation.expected_updated_at)) ||
        fields.slice(1).some(key => /^\s*#{1,6}\s/m.test(preparation[key]))) {
      throw new HttpError(400, "delivery_pi_preparation_invalid", "Review the objective preparation fields and use plain paragraphs for its narrative.");
    }
  }

  const record = await deliveryService.updateDeliveryWorkItem({
    ...input,
    ...(preparation ? { piPreparation: preparation } : {}),
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

function parseDeliveryWorkItemUpdateInput(input) {
  assertObject(input, "input");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const status = normalizeOptionalString(input.status, "input.status");
  const targetPi = normalizeOptionalString(input.target_pi, "input.target_pi");
  const clearTargetPi =
    parseOptionalBooleanInput(
      input.clear_target_pi,
      "input.clear_target_pi",
    ) ?? false;
  const assigneeLogin = normalizeOptionalString(
    input.assignee_login,
    "input.assignee_login",
  );
  const clearAssignee =
    parseOptionalBooleanInput(
      input.clear_assignee,
      "input.clear_assignee",
    ) ?? false;
  const responsibleLogin = normalizeOptionalString(
    input.responsible_login,
    "input.responsible_login",
  );
  const clearResponsible =
    parseOptionalBooleanInput(
      input.clear_responsible,
      "input.clear_responsible",
    ) ?? false;
  const description = normalizeOptionalString(
    input.description,
    "input.description",
  );
  const clearDescription =
    parseOptionalBooleanInput(
      input.clear_description,
      "input.clear_description",
    ) ?? false;
  const workNote = normalizeOptionalString(input.work_note, "input.work_note");
  const startDate = normalizeOptionalString(input.start_date, "input.start_date");
  const clearStartDate =
    parseOptionalBooleanInput(
      input.clear_start_date,
      "input.clear_start_date",
    ) ?? false;
  const dueDate = normalizeOptionalString(input.due_date, "input.due_date");
  const clearDueDate =
    parseOptionalBooleanInput(
      input.clear_due_date,
      "input.clear_due_date",
    ) ?? false;
  const estimatedWork = normalizeOptionalString(
    input.estimated_work,
    "input.estimated_work",
  );
  const clearEstimatedWork =
    parseOptionalBooleanInput(
      input.clear_estimated_work,
      "input.clear_estimated_work",
    ) ?? false;
  const remainingWork = normalizeOptionalString(
    input.remaining_work,
    "input.remaining_work",
  );
  const clearRemainingWork =
    parseOptionalBooleanInput(
      input.clear_remaining_work,
      "input.clear_remaining_work",
    ) ?? false;
  const percentComplete =
    input.percent_complete === undefined
      ? undefined
      : parsePositiveInteger(input.percent_complete, "input.percent_complete", {
          min: 0,
          max: 100,
        });
  const ownerRepo = normalizeOptionalString(input.owner_repo, "input.owner_repo");
  const deliveryTeam = normalizeOptionalString(
    input.delivery_team,
    "input.delivery_team",
  );
  const iteration = normalizeOptionalString(input.iteration, "input.iteration");
  const executionClassification = normalizeOptionalString(
    input.execution_classification,
    "input.execution_classification",
  );
  const acceptanceCriteria = normalizeOptionalString(
    input.acceptance_criteria,
    "input.acceptance_criteria",
  );
  const definitionOfReady = normalizeOptionalString(
    input.definition_of_ready,
    "input.definition_of_ready",
  );
  const definitionOfDone = normalizeOptionalString(
    input.definition_of_done,
    "input.definition_of_done",
  );
  const nfrCategory = normalizeOptionalString(
    input.nfr_category,
    "input.nfr_category",
  );
  const piObjectiveType = normalizeOptionalString(
    input.pi_objective_type,
    "input.pi_objective_type",
  );
  const piObjectiveReviewOutcome = normalizeOptionalString(
    input.pi_objective_review_outcome,
    "input.pi_objective_review_outcome",
  );
  const plannedBusinessValue =
    input.planned_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          input.planned_business_value,
          "input.planned_business_value",
          { min: 0 },
        );
  const actualBusinessValue =
    input.actual_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          input.actual_business_value,
          "input.actual_business_value",
          { min: 0 },
        );
  const roamState = normalizeOptionalString(input.roam_state, "input.roam_state");
  const riskOwner = normalizeOptionalString(input.risk_owner, "input.risk_owner");
  const riskReviewDate = normalizeOptionalString(
    input.risk_review_date,
    "input.risk_review_date",
  );
  const riskDisposition = normalizeOptionalString(
    input.risk_disposition,
    "input.risk_disposition",
  );
  const wsjfUserBusinessValue =
    input.wsjf_user_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          input.wsjf_user_business_value,
          "input.wsjf_user_business_value",
          { min: 0 },
        );
  const wsjfTimeCriticality =
    input.wsjf_time_criticality === undefined
      ? undefined
      : parsePositiveInteger(
          input.wsjf_time_criticality,
          "input.wsjf_time_criticality",
          { min: 0 },
        );
  const wsjfRiskReductionOpportunityEnablement =
    input.wsjf_rr_oe === undefined
      ? undefined
      : parsePositiveInteger(input.wsjf_rr_oe, "input.wsjf_rr_oe", {
          min: 0,
        });
  const wsjfJobSize =
    input.wsjf_job_size === undefined
      ? undefined
      : parsePositiveInteger(input.wsjf_job_size, "input.wsjf_job_size", {
          min: 1,
        });

  if (targetPi !== undefined && clearTargetPi) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.target_pi and input.clear_target_pi=true cannot be used together.",
    );
  }

  if (assigneeLogin !== undefined && clearAssignee) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.assignee_login and input.clear_assignee=true cannot be used together.",
    );
  }

  if (responsibleLogin !== undefined && clearResponsible) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.responsible_login and input.clear_responsible=true cannot be used together.",
    );
  }

  if (description !== undefined && clearDescription) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.description and input.clear_description=true cannot be used together.",
    );
  }

  if (startDate !== undefined && clearStartDate) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.start_date and input.clear_start_date=true cannot be used together.",
    );
  }

  if (dueDate !== undefined && clearDueDate) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.due_date and input.clear_due_date=true cannot be used together.",
    );
  }

  if (estimatedWork !== undefined && clearEstimatedWork) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.estimated_work and input.clear_estimated_work=true cannot be used together.",
    );
  }

  if (remainingWork !== undefined && clearRemainingWork) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.remaining_work and input.clear_remaining_work=true cannot be used together.",
    );
  }

  if (
    status === undefined &&
    targetPi === undefined &&
    !clearTargetPi &&
    assigneeLogin === undefined &&
    !clearAssignee &&
    responsibleLogin === undefined &&
    !clearResponsible &&
    description === undefined &&
    !clearDescription &&
    workNote === undefined &&
    startDate === undefined &&
    !clearStartDate &&
    dueDate === undefined &&
    !clearDueDate &&
    estimatedWork === undefined &&
    !clearEstimatedWork &&
    remainingWork === undefined &&
    !clearRemainingWork &&
    percentComplete === undefined &&
    input.subject === undefined &&
    executionClassification === undefined &&
    ownerRepo === undefined &&
    deliveryTeam === undefined &&
    iteration === undefined &&
    acceptanceCriteria === undefined &&
    definitionOfReady === undefined &&
    definitionOfDone === undefined &&
    nfrCategory === undefined &&
    piObjectiveType === undefined &&
    piObjectiveReviewOutcome === undefined &&
    plannedBusinessValue === undefined &&
    actualBusinessValue === undefined &&
    roamState === undefined &&
    riskOwner === undefined &&
    riskReviewDate === undefined &&
    riskDisposition === undefined &&
    wsjfUserBusinessValue === undefined &&
    wsjfTimeCriticality === undefined &&
    wsjfRiskReductionOpportunityEnablement === undefined &&
    wsjfJobSize === undefined
  ) {
    throw new HttpError(
      400,
      "validation_failed",
      "input must provide at least one delivery work-item update field.",
    );
  }

  return {
    acceptanceCriteria,
    actualBusinessValue,
    assigneeLogin,
    clearAssignee,
    clearDescription,
    clearDueDate,
    clearEstimatedWork,
    clearRemainingWork,
    clearResponsible,
    clearStartDate,
    clearTargetPi,
    definitionOfDone,
    definitionOfReady,
    deliveryTeam,
    description,
    dueDate,
    estimatedWork,
    executionClassification,
    iteration,
    nfrCategory,
    ownerRepo,
    percentComplete,
    piObjectiveType,
    piObjectiveReviewOutcome,
    plannedBusinessValue,
    remainingWork,
    responsibleLogin,
    riskDisposition,
    riskOwner,
    riskReviewDate,
    roamState,
    startDate,
    status,
    subject: normalizeOptionalString(input.subject, "input.subject"),
    targetPi,
    workNote,
    wsjfJobSize,
    wsjfRiskReductionOpportunityEnablement,
    wsjfTimeCriticality,
    wsjfUserBusinessValue,
  };
}

async function handleDeliveryWorkItemBulkUpdate({
  config,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemUpdateMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_update_not_configured",
      `Delivery work-item update is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");

  if (body.input.schema_version !== 1) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.schema_version must equal 1.",
    );
  }

  if (!Array.isArray(body.input.updates)) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.updates must be an array.",
    );
  }

  const correlationId = createCorrelationId(request);
  const results = [];

  for (let index = 0; index < body.input.updates.length; index += 1) {
    const update = body.input.updates[index];
    assertObject(update, `input.updates[${index}]`);
    assertNonEmptyString(
      update.target_work_package_id,
      `input.updates[${index}].target_work_package_id`,
    );

    const parsedInput = parseDeliveryWorkItemUpdateInput(update);
    const record = await deliveryService.updateDeliveryWorkItem({
      ...parsedInput,
      callerId: caller.id,
      correlationId: `${correlationId}-${index}`,
      workItemId: update.target_work_package_id.trim(),
    });

    if (!record) {
      throw new HttpError(
        404,
        "work_item_not_found",
        `Delivery work item ${update.target_work_package_id.trim()} not found.`,
      );
    }

    results.push(record);
  }

  sendJson(response, 200, {
    schema_version: 1,
    updated_count: results.length,
    workflow_id: "delivery-work-item-bulk-update",
    results,
  });
}

async function handleDeliveryWorkItemCreate({
  config,
  deliveryService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemCreateMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_create_not_configured",
      `Delivery work-item create is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.parent_work_item_id, "input.parent_work_item_id");
  assertNonEmptyString(body.input.type, "input.type");
  assertNonEmptyString(body.input.subject, "input.subject");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const status = normalizeOptionalString(body.input.status, "input.status");
  const targetPi = normalizeOptionalString(body.input.target_pi, "input.target_pi");
  const assigneeLogin = normalizeOptionalString(
    body.input.assignee_login,
    "input.assignee_login",
  );
  const responsibleLogin = normalizeOptionalString(
    body.input.responsible_login,
    "input.responsible_login",
  );
  const description = normalizeOptionalString(
    body.input.description,
    "input.description",
  );
  const startDate = normalizeOptionalString(body.input.start_date, "input.start_date");
  const dueDate = normalizeOptionalString(body.input.due_date, "input.due_date");
  const ownerRepo = normalizeOptionalString(body.input.owner_repo, "input.owner_repo");
  const deliveryTeam = normalizeOptionalString(
    body.input.delivery_team,
    "input.delivery_team",
  );
  const iteration = normalizeOptionalString(body.input.iteration, "input.iteration");
  const executionClassification = normalizeOptionalString(
    body.input.execution_classification,
    "input.execution_classification",
  );
  const acceptanceCriteria = normalizeOptionalString(
    body.input.acceptance_criteria,
    "input.acceptance_criteria",
  );
  const definitionOfReady = normalizeOptionalString(
    body.input.definition_of_ready,
    "input.definition_of_ready",
  );
  const definitionOfDone = normalizeOptionalString(
    body.input.definition_of_done,
    "input.definition_of_done",
  );
  const nfrCategory = normalizeOptionalString(
    body.input.nfr_category,
    "input.nfr_category",
  );
  const piObjectiveType = normalizeOptionalString(
    body.input.pi_objective_type,
    "input.pi_objective_type",
  );
  const piObjectiveReviewOutcome = normalizeOptionalString(
    body.input.pi_objective_review_outcome,
    "input.pi_objective_review_outcome",
  );
  const plannedBusinessValue =
    body.input.planned_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          body.input.planned_business_value,
          "input.planned_business_value",
          { min: 0 },
        );
  const actualBusinessValue =
    body.input.actual_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          body.input.actual_business_value,
          "input.actual_business_value",
          { min: 0 },
        );
  const roamState = normalizeOptionalString(body.input.roam_state, "input.roam_state");
  const riskOwner = normalizeOptionalString(body.input.risk_owner, "input.risk_owner");
  const riskReviewDate = normalizeOptionalString(
    body.input.risk_review_date,
    "input.risk_review_date",
  );
  const riskDisposition = normalizeOptionalString(
    body.input.risk_disposition,
    "input.risk_disposition",
  );
  const wsjfUserBusinessValue =
    body.input.wsjf_user_business_value === undefined
      ? undefined
      : parsePositiveInteger(
          body.input.wsjf_user_business_value,
          "input.wsjf_user_business_value",
          { min: 0 },
        );
  const wsjfTimeCriticality =
    body.input.wsjf_time_criticality === undefined
      ? undefined
      : parsePositiveInteger(
          body.input.wsjf_time_criticality,
          "input.wsjf_time_criticality",
          { min: 0 },
        );
  const wsjfRiskReductionOpportunityEnablement =
    body.input.wsjf_rr_oe === undefined
      ? undefined
      : parsePositiveInteger(body.input.wsjf_rr_oe, "input.wsjf_rr_oe", {
          min: 0,
        });
  const wsjfJobSize =
    body.input.wsjf_job_size === undefined
      ? undefined
      : parsePositiveInteger(body.input.wsjf_job_size, "input.wsjf_job_size", {
          min: 1,
        });

  const estimatedWork =
    body.input.estimated_work === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.estimated_work, "input.estimated_work");
          return body.input.estimated_work.trim();
        })();
  const remainingWork =
    body.input.remaining_work === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.remaining_work, "input.remaining_work");
          return body.input.remaining_work.trim();
        })();
  const percentComplete =
    body.input.percent_complete === undefined
      ? undefined
      : parsePositiveInteger(body.input.percent_complete, "input.percent_complete", {
          min: 0,
          max: 100,
        });

  const record = await deliveryService.createDeliveryWorkItem({
    acceptanceCriteria,
    actualBusinessValue,
    assigneeLogin,
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    definitionOfDone,
    definitionOfReady,
    deliveryTeam,
    description,
    dueDate,
    estimatedWork,
    executionClassification,
    iteration,
    nfrCategory,
    ownerRepo,
    parentWorkItemId: body.input.parent_work_item_id.trim(),
    percentComplete,
    piObjectiveType,
    piObjectiveReviewOutcome,
    plannedBusinessValue,
    remainingWork,
    responsibleLogin,
    riskDisposition,
    riskOwner,
    riskReviewDate,
    roamState,
    startDate,
    status,
    subject: body.input.subject.trim(),
    targetPi,
    type: body.input.type.trim(),
    wsjfJobSize,
    wsjfRiskReductionOpportunityEnablement,
    wsjfTimeCriticality,
    wsjfUserBusinessValue,
  });

  if (!record) {
    throw new HttpError(
      404,
      "parent_work_item_not_found",
      "Parent delivery work item not found.",
    );
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemMove({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemMoveMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_move_not_configured",
      `Delivery work-item move is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.new_parent_work_item_id, "input.new_parent_work_item_id");

  const workNote =
    body.input.work_note === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.work_note, "input.work_note");
          return body.input.work_note.trim();
        })();

  const record = await deliveryService.moveDeliveryWorkItem({
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    newParentWorkItemId: body.input.new_parent_work_item_id.trim(),
    workItemId,
    workNote,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemBlocker({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemBlockerMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_blocker_not_configured",
      `Delivery work-item blocker management is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.action, "input.action");

  const action = body.input.action.trim();
  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const record = await deliveryService.manageDeliveryBlocker({
    action,
    blockerDecisionPath: normalizeOptionalString(
      body.input.blocker_decision_path,
      "input.blocker_decision_path",
    ),
    blockerDiscoveredOn: normalizeOptionalString(
      body.input.blocker_discovered_on,
      "input.blocker_discovered_on",
    ),
    blockerFollowUpOwner: normalizeOptionalString(
      body.input.blocker_follow_up_owner,
      "input.blocker_follow_up_owner",
    ),
    blockerImpact: normalizeOptionalString(
      body.input.blocker_impact,
      "input.blocker_impact",
    ),
    blockerJustification: normalizeOptionalString(
      body.input.blocker_justification,
      "input.blocker_justification",
    ),
    blockerOwner: normalizeOptionalString(
      body.input.blocker_owner,
      "input.blocker_owner",
    ),
    blockerReviewDate: normalizeOptionalString(
      body.input.blocker_review_date,
      "input.blocker_review_date",
    ),
    blockerStatement: normalizeOptionalString(
      body.input.blocker_statement,
      "input.blocker_statement",
    ),
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    resumeStatus: normalizeOptionalString(
      body.input.resume_status,
      "input.resume_status",
    ),
    workItemId,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemDependency({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemDependencyMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_dependency_not_configured",
      `Delivery work-item dependency management is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.action, "input.action");
  assertNonEmptyString(body.input.depends_on_work_item_id, "input.depends_on_work_item_id");

  const action = body.input.action.trim();
  const lag =
    body.input.lag === undefined
      ? undefined
      : parsePositiveInteger(body.input.lag, "input.lag", {
          min: Number.MIN_SAFE_INTEGER,
          max: Number.MAX_SAFE_INTEGER,
        });
  const clearLag =
    parseOptionalBooleanInput(body.input.clear_lag, "input.clear_lag") ?? false;
  const description =
    body.input.description === undefined
      ? undefined
      : (() => {
          assertNonEmptyString(body.input.description, "input.description");
          return body.input.description.trim();
        })();
  const clearDescription =
    parseOptionalBooleanInput(
      body.input.clear_description,
      "input.clear_description",
    ) ?? false;

  if (lag !== undefined && clearLag) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.lag and input.clear_lag=true cannot be used together.",
    );
  }

  if (description !== undefined && clearDescription) {
    throw new HttpError(
      400,
      "validation_failed",
      "input.description and input.clear_description=true cannot be used together.",
    );
  }

  const record = await deliveryService.manageDeliveryDependency({
    action,
    callerId: caller.id,
    clearDescription,
    clearLag,
    correlationId: createCorrelationId(request),
    dependsOnWorkItemId: body.input.depends_on_work_item_id.trim(),
    description,
    lag,
    targetWorkItemId: workItemId,
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleDeliveryWorkItemParking({
  config,
  deliveryService,
  request,
  response,
  workItemId,
}) {
  const caller = authenticateCaller(request, config);
  assertDeliveryMutationAuthority(caller);
  const missing = getDeliveryWorkItemParkingMissingConfig(config);
  if (missing.length > 0) {
    throw new HttpError(
      503,
      "delivery_work_item_parking_not_configured",
      `Delivery work-item parking is not configured: ${missing.join(", ")}.`,
    );
  }

  const body = await readJsonBody(request);
  assertObject(body.input, "input");
  assertNonEmptyString(body.input.action, "input.action");

  const normalizeOptionalString = (value, fieldName) => {
    if (value === undefined) {
      return undefined;
    }

    assertNonEmptyString(value, fieldName);
    return value.trim();
  };

  const record = await deliveryService.manageDeliveryParking({
    action: body.input.action.trim(),
    callerId: caller.id,
    correlationId: createCorrelationId(request),
    parkDecision: normalizeOptionalString(
      body.input.park_decision,
      "input.park_decision",
    ),
    parkReason: normalizeOptionalString(
      body.input.park_reason,
      "input.park_reason",
    ),
    parkReviewDate: normalizeOptionalString(
      body.input.park_review_date,
      "input.park_review_date",
    ),
    resumeStatus: normalizeOptionalString(
      body.input.resume_status,
      "input.resume_status",
    ),
    retirementReason: normalizeOptionalString(
      body.input.retirement_reason,
      "input.retirement_reason",
    ),
    workItemId,
    workNote: normalizeOptionalString(
      body.input.work_note,
      "input.work_note",
    ),
  });

  if (!record) {
    throw new HttpError(404, "work_item_not_found", "Delivery work item not found.");
  }

  sendJson(response, 200, record);
}

async function handleListOrchestrationDefinitions({
  config,
  orchestrationService,
  request,
  response,
}) {
  authenticateCaller(request, config);
  sendJson(response, 200, {
    schema_version: 1,
    definitions: orchestrationService.listDefinitions(),
  });
}

async function handleGetOrchestrationDefinition({
  config,
  definitionId,
  orchestrationService,
  request,
  response,
  url,
}) {
  authenticateCaller(request, config);
  const version = parsePositiveInteger(
    url.searchParams.get("version") ?? 1,
    "version",
  );
  const definition = orchestrationService.getDefinition(
    definitionId,
    version,
  );
  if (!definition) {
    throw new HttpError(
      404,
      "orchestration_definition_not_found",
      "Orchestration definition version not found.",
    );
  }
  sendJson(response, 200, definition);
}

async function handleStartOrchestrationRun({
  config,
  orchestrationService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  const result = await orchestrationService.startRun(body, {
    callerId: caller.id,
  });
  sendJson(response, result.duplicate ? 200 : 202, result);
}

async function handleListOrchestrationRuns({
  config,
  orchestrationService,
  request,
  response,
  url,
}) {
  const caller = authenticateCaller(request, config);
  const limit =
    parsePositiveInteger(url.searchParams.get("limit"), "limit", {
      min: 1,
      max: 100,
    }) ?? (url.searchParams.get("view") === "register" ? 25 : 50);
  if (url.searchParams.get("view") === "register") {
    if ([...url.searchParams.keys()].some(key => !["view", "cursor", "limit"].includes(key) || url.searchParams.getAll(key).length !== 1) || limit > 25) {
      throw new HttpError(400, "orchestration_page_invalid", "Select one run page with a limit from1 to25.");
    }
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 4096)) throw new HttpError(400, "orchestration_page_invalid", "The run continuation is invalid.");
    const page = await orchestrationService.listRunPage({ limit, cursor, callerId: caller.id });
    sendJson(response, 200, { schema_version: 1, ...page });
    return;
  }
  const runs = await orchestrationService.listRuns({
    limit,
    callerId: caller.id,
  });
  sendJson(response, 200, {
    schema_version: 1,
    runs,
  });
}

async function handleGetOrchestrationRun({
  config,
  orchestrationService,
  request,
  response,
  runId,
}) {
  const caller = authenticateCaller(request, config);
  const run = await orchestrationService.getRun(runId, {
    callerId: caller.id,
  });
  sendSourceProjection(response, request, run, () => ({
    recordRef: `oos://orchestration/runs/${runId}`,
    sourceOwner: "operator-orchestration-service",
    sourceRevision: sourceRevisionDigest(run),
    sourceTimestamp: run.last_projected_at ?? run.created_at,
  }));
}

async function handleControlOrchestrationRun({
  config,
  orchestrationService,
  request,
  response,
  runId,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  const run = await orchestrationService.controlRun(runId, body, {
    callerId: caller.id,
  });
  sendJson(response, 200, run);
}

async function handleStartControlledProofExecution({
  config,
  orchestrationService,
  request,
  response,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  const result = await orchestrationService.startControlledProofExecution(
    body,
    { callerId: caller.id },
  );
  sendJson(response, result.duplicate ? 200 : 202, result);
}

async function handleGetControlledProofExecution({
  config,
  orchestrationService,
  request,
  response,
  runId,
}) {
  const caller = authenticateCaller(request, config);
  const result = await orchestrationService.getControlledProofExecution(
    runId,
    { callerId: caller.id },
  );
  sendJson(response, 200, result);
}

async function handleControlControlledProofExecution({
  config,
  orchestrationService,
  request,
  response,
  runId,
}) {
  const caller = authenticateCaller(request, config);
  const body = await readJsonBody(request);
  const result = await orchestrationService.controlControlledProofExecution(
    runId,
    body,
    { callerId: caller.id },
  );
  sendJson(response, 200, result);
}

async function handlePlatformOperation({
  action,
  config,
  operationId = null,
  intentId = null,
  platformOperationService,
  request,
  response,
  url = null,
}) {
  if (!platformOperationService) {
    throw new HttpError(
      503,
      "platform_operation_not_configured",
      "The bounded Platform operation adapter is not configured.",
    );
  }
  const caller = authenticateCaller(request, config);
  if (action === "source-preparation-list") {
    const limit = Number(url?.searchParams.get("limit") ?? "100");
    const workItemRef = url?.searchParams.get("work_item_ref") ?? null;
    sendJson(response, 200, await platformOperationService.listSourcePreparations({ callerId: caller.id, limit, workItemRef }));
    return;
  }
  if (action === "source-preparation-read") {
    const verifyStart = url?.searchParams.get("verify_start") === "true";
    if ([...url.searchParams].some(([key, value]) => key !== "verify_start" || value !== "true" || url.searchParams.getAll(key).length !== 1)) {
      throw new HttpError(400, "platform_source_preparation_query_invalid", "Choose the current repository access review.");
    }
    sendJson(response, 200, await platformOperationService.readSourcePreparation({ callerId: caller.id, intentId, ...(verifyStart ? { verifyStart } : {}) }), { cacheControl: "no-store" });
    return;
  }
  if (action === "catalog") {
    sendJson(response, 200, await platformOperationService.catalog({ callerId: caller.id }));
    return;
  }
  if (action === "list") {
    const requestedLimit = Number.parseInt(url?.searchParams.get("limit") ?? "100", 10);
    sendJson(response, 200, await platformOperationService.list({
      callerId: caller.id,
      limit: requestedLimit,
    }));
    return;
  }
  if (action === "read") {
    sendJson(response, 200, await platformOperationService.get({
      callerId: caller.id,
      operationId,
    }));
    return;
  }
  const body = await readJsonBody(request);
  if (action === "source-preparation-create") {
    assertObject(body.preparation, "preparation");
    if (Object.keys(body).length !== 1) throw new HttpError(400, "platform_source_preparation_invalid", "Only the closed preparation request is admitted.");
    sendJson(response, 201, await platformOperationService.prepareSourceCredential({ callerId: caller.id, input: body.preparation }));
    return;
  }
  if (action === "submit") {
    assertObject(body.command, "command");
    sendJson(response, 202, await platformOperationService.submit({
      callerId: caller.id,
      input: body.command,
    }));
    return;
  }
  assertObject(body.control, "control");
  sendJson(response, 200, await platformOperationService.control({
    callerId: caller.id,
    input: body.control,
    operationId,
  }));
}

export function createApp({
  membershipService = null,
  intakeRoot = null,
  intakeReviewRoot = null,
  savedWorkService = null,
  agentConsoleService = null,
  audit = null,
  catalogService = null,
  config,
  deliveryArtArtifactService = null,
  deliveryArtWorkSessionService = null,
  deliveryChangeService = null,
  deliveryCloseoutService = null,
  deliveryService,
  ideaService,
  lifecycleTransitionService = null,
  modelProfileRequestService = null,
  modelOperationsService = null,
  openProjectClient,
  orchestrationService,
  platformOperationService = null,
  proposalWorkflowService,
  proposalTargetApplicationService = null,
  productPublicationService = null,
  prototypeLandingService = null,
  prototypeAuthoringService = null,
  repositoryOwnerBootstrapService = null,
  prototypeMaturityService = null,
  prototypeClosureService = null,
  prototypeClosureOwnerReadbackService = null,
  prototypeDeliveryApplicationService,
  refinementService = null,
  repositoryCustodyService = null,
  repositoryLifecycleService = null,
  workspaceIntakeService = null,
  workspaceInventoryService = null,
  workDesignService = null,
  workflowActivityService = null,
}) {
  const intake = createIntakeReview({root:intakeReviewRoot,audit,
    routes:intakeRoutes({ideaService,prototypeDeliveryApplicationService,proposalWorkflowService})});
  const deliveryHistoryReader = createDeliveryHistoryReader({
    openProjectClient,
    intakeOptions: { root: intakeRoot, namespace: config.openProject, probe: openProjectClient?.probeIntakeSources },
    deliveryService, prototypeDeliveryApplicationService,
    proposalWorkflowService, workDesignService, refinementService, deliveryCloseoutService });
  return async function app(request, response) {
    try {
      const url = new URL(request.url, "http://localhost");

      if ((request.method === "GET" && /^\/v1\/operator-saved-work\/[^/]+\/[^/]+$/.test(url.pathname)) ||
          (request.method === "POST" && /^\/v1\/operator-saved-work\/[^/]+\/[^/]+$/.test(url.pathname))) {
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "Saved operator work");
        const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
        if (!savedWorkService) throw new HttpError(503, "saved_work_unavailable", "The reviewed private saved-work owner is unavailable.");
        const allowedQuery = request.method === "GET" ? ["recovery_id"] : ["action"];
        if ([...url.searchParams.keys()].some(key => !allowedQuery.includes(key) || url.searchParams.getAll(key).length !== 1))
          throw new HttpError(400, "saved_work_query_invalid", "Use only the bounded save or recovery selector.");
        const identity = { callerId: caller.id, operatorId, kind: url.pathname.split("/")[3], subjectId: decodeURIComponent(url.pathname.split("/")[4]) };
        try {
          if (request.method === "GET") {
            const result = savedWorkService.read(identity, url.searchParams.get("recovery_id"));
            sendSourceProjection(response, request, result, () => ({ recordRef: `oos://operator-saved-work/${identity.kind}/${identity.subjectId}`,
              sourceOwner: "operator-orchestration-service", sourceRevision: sourceRevisionDigest(result),
              sourceRef: `oos://operator-saved-work/${identity.kind}/${identity.subjectId}${url.searchParams.has("recovery_id") ? `?recovery_id=${url.searchParams.get("recovery_id")}` : ""}`,
              sourceTimestamp: new Date().toISOString() }));
          } else {
            // Saving one's own inert conversation grants no Delivery mutation.
            if (identity.kind !== "advisor-conversation") assertDeliveryMutationAuthority(caller);
            const input = await readJsonBody(request, { canonical: true, maxBytes: 4 * 1024 * 1024 });
            if (url.searchParams.get("action") === "preserve") sendJson(response, 200, await savedWorkService.preserve(identity, input));
            else if (!url.searchParams.has("action")) sendJson(response, 200, await savedWorkService.save(identity, input));
            else throw new HttpError(400, "saved_work_action_invalid", "Use a save or original-record preservation action.");
          }
        } catch (error) {
          if (error instanceof SavedWorkError) throw new HttpError(error.statusCode, error.code, error.message);
          throw error;
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/healthz") {
        sendJson(response, 200, {
          ok: true,
          status: "live",
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/readyz") {
        const readiness = await buildReadiness(config, openProjectClient, Boolean(agentConsoleService));
        sendJson(response, readiness.ready ? 200 : 503, readiness);
        return;
      }

      if (request.method === "GET" && url.pathname === "/version") {
        sendJson(response, 200, {
          service: config.service.name,
          version: config.service.version,
          gitCommit: config.service.gitCommit,
          callerAuthMode: getCallerAuthMode(config),
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/agent-console/activity") {
        await handleAgentConsole({ action: "activity", agentConsoleService, config, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/agent-console/sessions") {
        await handleAgentConsole({ action: "create", agentConsoleService, config, request, response });
        return;
      }
      if (request.method === "POST" && /^\/v1\/agent-console\/sessions\/[^/]+\/invocations$/.test(url.pathname)) {
        await handleAgentConsole({
          action: "invoke",
          agentConsoleService,
          config,
          request,
          response,
          sessionId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (request.method === "POST" && /^\/v1\/agent-console\/sessions\/[^/]+\/actions$/.test(url.pathname)) {
        await handleAgentConsole({
          action: "execute-action",
          agentConsoleService,
          config,
          request,
          response,
          sessionId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (request.method === "POST" && /^\/v1\/agent-console\/sessions\/[^/]+\/close$/.test(url.pathname)) {
        await handleAgentConsole({
          action: "close",
          agentConsoleService,
          config,
          request,
          response,
          sessionId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (request.method === "GET" && /^\/v1\/agent-console\/sessions\/[^/]+$/.test(url.pathname)) {
        await handleAgentConsole({
          action: "read",
          agentConsoleService,
          config,
          request,
          response,
          sessionId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/workflow-activity"
      ) {
        await handleWorkflowActivityList({
          config,
          request,
          response,
          url,
          workflowActivityService,
        });
        return;
      }

      if (url.pathname.startsWith("/v1/model-operations/")) {
        let action = null, requestId;
        if (request.method === "GET" && url.pathname === "/v1/model-operations/registry") action = "registry";
        else if (request.method === "GET" && /^\/v1\/model-operations\/configuration\/[^/]+$/.test(url.pathname)) { action = "configuration"; requestId = url.pathname.split("/")[4]; }
        else if (request.method === "GET" && url.pathname === "/v1/model-operations/catalogue") action = "catalogue";
        else if (request.method === "GET" && url.pathname === "/v1/model-operations/requests") action = "list";
        else if (request.method === "POST" && url.pathname === "/v1/model-operations/requests") action = "create";
        else if (request.method === "GET" && /^\/v1\/model-operations\/requests\/[^/]+$/.test(url.pathname)) { action = "read"; requestId = decodeURIComponent(url.pathname.split("/")[4]); }
        else if (request.method === "POST" && /^\/v1\/model-operations\/requests\/[^/]+\/controls$/.test(url.pathname)) { action = "control"; requestId = decodeURIComponent(url.pathname.split("/")[4]); }
        else if (request.method === "GET" && url.pathname === "/v1/model-operations/connections") action = "connections";
        else if (request.method === "POST" && url.pathname === "/v1/model-operations/connections/commands") action = "connectionCommand";
        else if (request.method === "POST" && url.pathname === "/v1/model-operations/connections/credentials") action = "connectionCredentials";
        else if (request.method === "POST" && url.pathname === "/v1/model-operations/connections/reconcile") action = "reconcileConnection";
        else if (request.method === "GET" && /^\/v1\/model-operations\/connections\/operations\/[^/]+$/.test(url.pathname)) { action = "connectionOperation"; requestId = decodeURIComponent(url.pathname.split("/")[5]); }
        if (action) {
          await handleModelOperations({ action, config, modelOperationsService, request, requestId, response, url });
          return;
        }
      }

      if (request.method === "POST" && url.pathname === "/v1/model-profile-requests/lifecycle/prepare") {
        await handleModelProfileRequest({action:"lifecycle-prepare",config,modelProfileRequestService,request,response,url});return;
      }
      if (request.method === "POST" && url.pathname === "/v1/model-profile-requests/lifecycle/revise") {
        await handleModelProfileRequest({action:"lifecycle-revise",config,modelProfileRequestService,request,response,url});return;
      }
      if (request.method === "POST" && url.pathname === "/v1/model-profile-requests/lifecycle/submit") {
        await handleModelProfileRequest({action:"lifecycle-submit",config,modelProfileRequestService,request,response,url});return;
      }
      if (request.method === "GET" && /^\/v1\/model-profile-requests\/[^/]+\/lifecycle$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"lifecycle",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "GET" && /^\/v1\/model-profile-requests\/[^/]+\/operation$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"operation",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "POST" && /^\/v1\/model-profile-requests\/[^/]+\/operation$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"operation",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "POST" && /^\/v1\/model-profile-requests\/[^/]+\/review-decisions$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"review-decision",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "GET" && /^\/v1\/model-profile-requests\/[^/]+\/security-acceptance$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"security-acceptance",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "POST" && /^\/v1\/model-profile-requests\/[^/]+\/security-acceptance$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"security-acceptance",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "GET" && /^\/v1\/model-profile-requests\/[^/]+\/decisions\/[^/]+$/.test(url.pathname)) {
        await handleModelProfileRequest({action:"decision",config,modelProfileRequestService,request,requestId:decodeURIComponent(url.pathname.split("/")[3]),response,url});return;
      }
      if (request.method === "GET" && url.pathname === "/v1/model-profile-requests/options") {
        await handleModelProfileRequest({action:"options",config,modelProfileRequestService,request,response});return;
      }
      if (request.method === "POST" && url.pathname === "/v1/model-profile-requests/submit-prepared") {
        await handleModelProfileRequest({action:"submit-prepared",config,modelProfileRequestService,request,response});return;
      }
      if (request.method === "POST" && url.pathname === "/v1/model-profile-requests") {
        await handleModelProfileRequest({ action: "create", config, modelProfileRequestService, request, response });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/model-profile-requests") {
        await handleModelProfileRequest({ action: "list", config, modelProfileRequestService, request, response, url });
        return;
      }
      if (request.method === "POST" && /^\/v1\/model-profile-requests\/[^/]+\/commands$/.test(url.pathname)) {
        await handleModelProfileRequest({
          action: "command",
          config,
          modelProfileRequestService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[3]),
          response,
        });
        return;
      }
      if (request.method === "POST" && /^\/v1\/model-profile-requests\/[^/]+\/fulfillment$/.test(url.pathname)) {
        await handleModelProfileRequest({
          action: "fulfill",
          config,
          modelProfileRequestService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[3]),
          response,
        });
        return;
      }
      if (request.method === "GET" && /^\/v1\/model-profile-requests\/[^/]+$/.test(url.pathname)) {
        await handleModelProfileRequest({
          action: "read",
          config,
          modelProfileRequestService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[3]),
          response,
        });
        return;
      }

      if (request.method === "GET" && /^\/v1\/product-publications\/products\/[^/]+\/preparation$/.test(url.pathname)) {
        await handleProductPublication({ action: "prepare", config, productPublicationService, request,
          productId: decodeURIComponent(url.pathname.split("/")[4]), response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/product-publications") {
        await handleProductPublication({
          action: "submit",
          config,
          productPublicationService,
          request,
          response,
        });
        return;
      }
      if (request.method === "GET" && /^\/v1\/product-publications\/[^/]+$/.test(url.pathname)) {
        await handleProductPublication({
          action: "read",
          config,
          productPublicationService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[3]),
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/lifecycle-transitions"
      ) {
        await handleLifecycleTransitionCreate({
          config,
          lifecycleTransitionService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/lifecycle-transitions"
      ) {
        await handleLifecycleTransitionList({
          config,
          lifecycleTransitionService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/lifecycle-transitions\/[^/]+\/history$/.test(url.pathname)
      ) {
        await handleLifecycleTransitionHistory({
          config,
          lifecycleTransitionService,
          request,
          response,
          transitionId: decodeURIComponent(url.pathname.split("/")[3]),
          url,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/lifecycle-transitions\/[^/]+\/events$/.test(url.pathname)
      ) {
        await handleLifecycleTransitionAppend({
          config,
          lifecycleTransitionService,
          request,
          response,
          transitionId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/lifecycle-transitions\/[^/]+$/.test(url.pathname)
      ) {
        await handleLifecycleTransitionRead({
          config,
          lifecycleTransitionService,
          request,
          response,
          transitionId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/commands\/[^/]+$/.test(url.pathname)
      ) {
        const segments = url.pathname.split("/");
        await handleDeliveryArtWorkSessionCommandRead({
          config, deliveryArtWorkSessionService, request, response,
          workItemId: decodeURIComponent(segments[3]),
          commandId: decodeURIComponent(segments[6]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session$/.test(url.pathname)
      ) {
        await handleGetDeliveryArtWorkSession({
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/preflight$/.test(url.pathname)
      ) {
        await handlePreflightDeliveryArtWorkSession({
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/context$/.test(url.pathname)
      ) {
        await handleDeliveryArtLifecycleContext({
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/files$/.test(url.pathname)) {
        await handleDeliveryArtSourceRealization({ action: "files", config, deliveryArtWorkSessionService,
          request, response, url, workItemId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/draft$/.test(url.pathname)) {
        await handleDeliveryArtSourceRealization({ action: "draft", config, deliveryArtWorkSessionService,
          request, response, url, workItemId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/draft$/.test(url.pathname)) {
        await handleDeliveryArtSourceRealization({ action: "saveDraft", config, deliveryArtWorkSessionService,
          request, response, url, workItemId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }

      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/assist$/.test(url.pathname)) {
        await handleDeliveryArtSourceRealization({ action: "assist", config, deliveryArtWorkSessionService, request, response, url, workItemId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization$/.test(url.pathname)
      ) {
        await handleDeliveryArtSourceRealization({
          action: "read",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          url,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/start$/.test(url.pathname)
      ) {
        await handleDeliveryArtSourceRealization({
          action: "start",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/continue$/.test(url.pathname)
      ) {
        await handleDeliveryArtSourceRealization({
          action: "continue",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/cancel$/.test(url.pathname)
      ) {
        await handleDeliveryArtSourceRealization({
          action: "cancel",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/realization\/recover$/.test(url.pathname)
      ) {
        await handleDeliveryArtSourceRealization({
          action: "recover",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/start$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "start",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/continue$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "continue",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/reconstruct$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "reconstruct",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/recover$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "recover",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/merge$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "merge",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/work-session\/close$/.test(url.pathname)
      ) {
        await handleDeliveryArtWorkSessionCommand({
          action: "close",
          config,
          deliveryArtWorkSessionService,
          request,
          response,
          workItemId: decodeURIComponent(url.pathname.split("/")[3]),
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/workspace-intake/preparations") {
        await handleWorkspaceIntake({ action: "prepare", config, workspaceIntakeService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/workspace-intake/source-candidates") {
        await handleWorkspaceIntake({ action: "attest", config, workspaceIntakeService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/workspace-intake/requests") {
        await handleWorkspaceIntake({ action: "submit", config, workspaceIntakeService, request, response });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/workspace-intake/requests") {
        await handleWorkspaceIntake({ action: "list", config, workspaceIntakeService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/workspace-intake\/requests\/[^/]+$/.test(url.pathname)) {
        await handleWorkspaceIntake({ action: "read", config, workspaceIntakeService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-intake\/requests\/[^/]+\/continue$/.test(url.pathname)) {
        await handleWorkspaceIntake({ action: "continue", config, workspaceIntakeService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-intake\/requests\/[^/]+\/cancel$/.test(url.pathname)) {
        await handleWorkspaceIntake({ action: "cancel", config, workspaceIntakeService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/workspace-inventory/repository-status") {
        await handleWorkspaceInventory({ action: "instance-status", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/workspace-inventory\/repository-migrations\/[a-z0-9][a-z0-9._-]{0,185}\/preparation$/.test(url.pathname)) {
        const name = url.pathname.split("/")[4];
        await handleWorkspaceInventory({ action: "migration-prepare", config, workspaceInventoryService, request, response, requestId: name });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-inventory\/repository-migrations\/[a-z0-9][a-z0-9._-]{0,185}$/.test(url.pathname)) {
        const name = url.pathname.split("/")[4];
        await handleWorkspaceInventory({ action: "migration-accept", config, workspaceInventoryService, request, response, requestId: name });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/workspace-inventory/instance-records") {
        await handleWorkspaceInventory({ action: "instance-registry", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/workspace-inventory/registry") {
        await handleWorkspaceInventory({ action: "registry", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/workspace-inventory/preparations") {
        await handleWorkspaceInventory({ action: "prepare", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/workspace-inventory/promotions") {
        await handleWorkspaceInventory({ action: "list", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/workspace-inventory/promotions") {
        await handleWorkspaceInventory({ action: "submit", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/workspace-inventory\/promotions\/[^/]+$/.test(url.pathname)) {
        await handleWorkspaceInventory({ action: "read", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-inventory\/promotions\/[^/]+\/continue$/.test(url.pathname)) {
        await handleWorkspaceInventory({ action: "continue", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-inventory\/promotions\/[^/]+\/cancel$/.test(url.pathname)) {
        await handleWorkspaceInventory({ action: "cancel", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/workspace-inventory/lifecycle/preparations") {
        await handleWorkspaceInventoryLifecycle({ action: "prepare", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/workspace-inventory/lifecycle/requests") {
        await handleWorkspaceInventoryLifecycle({ action: "list", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/workspace-inventory/lifecycle/requests") {
        await handleWorkspaceInventoryLifecycle({ action: "submit", config, workspaceInventoryService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/workspace-inventory\/lifecycle\/requests\/[^/]+$/.test(url.pathname)) {
        await handleWorkspaceInventoryLifecycle({ action: "read", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[5]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-inventory\/lifecycle\/requests\/[^/]+\/continue$/.test(url.pathname)) {
        await handleWorkspaceInventoryLifecycle({ action: "continue", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[5]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/workspace-inventory\/lifecycle\/requests\/[^/]+\/cancel$/.test(url.pathname)) {
        await handleWorkspaceInventoryLifecycle({ action: "cancel", config, workspaceInventoryService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[5]) });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/prototypes") {
        await handlePrototypeLanding({ action: "records", config, prototypeLandingService, prototypeMaturityService, prototypeClosureService, request, response, url });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/repository-owner-bootstrap/preparations") {
        await handleRepositoryOwnerBootstrap({ action: "prepare", config, repositoryOwnerBootstrapService, request, response, url }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/repository-owner-bootstrap/manual-checks") {
        await handleRepositoryOwnerBootstrap({ action: "manualChecks", config, repositoryOwnerBootstrapService, request, response, url }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/repository-owner-bootstrap/controls-readiness") {
        await handleRepositoryOwnerBootstrap({ action: "checkControls", config, repositoryOwnerBootstrapService, request, response, url }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/repository-owner-bootstrap/requests") {
        await handleRepositoryOwnerBootstrap({ action: "create", config, repositoryOwnerBootstrapService, request, response, url }); return;
      }
      if (request.method === "GET" && url.pathname === "/v1/repository-owner-bootstrap/requests") {
        await handleRepositoryOwnerBootstrap({ action: "list", config, repositoryOwnerBootstrapService, request, response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "read", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "GET" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/draft$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "draft", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/session$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "start", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/existing-checkout$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "materializeExisting", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/cancel-unapplied$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "cancelUnapplied", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/accept$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "accept", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/recover$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "recover", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/publish$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "publish", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/review$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "review", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/merge$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "merge", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/repository-owner-bootstrap\/requests\/[^/]+\/close$/.test(url.pathname)) {
        await handleRepositoryOwnerBootstrap({ action: "close", config, repositoryOwnerBootstrapService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/settings$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "settings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/settings\/inspection$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "inspectSettings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/settings$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "saveSettings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/instance$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instance", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/instances$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instances", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/instance\/commands\/[^/]+\/logs$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instanceLogs", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/instance\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "readInstanceOperation", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/instance\/control$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "controlInstance", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/settings$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "settings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/settings\/inspection$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "inspectSettings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/settings$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "saveSettings", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/instance$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instance", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/instances$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instances", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/instance\/commands\/[^/]+\/logs$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "instanceLogs", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/instance\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "readInstanceOperation", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/instance\/control$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "controlInstance", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "overview", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/run$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "run", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "read", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/project-runtime\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "reconcile", config, projectRuntime: platformOperationService?.projectRuntime,
          request, requestId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "overview", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/run$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "run", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "read", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "POST" && /^\/v1\/delivery-work-items\/[^/]+\/work-session\/project-runtime\/commands\/[^/]+$/.test(url.pathname)) {
        await handleSavedProjectRuntime({ action: "reconcile", config, projectRuntime: platformOperationService?.projectRuntime,
          request, workItemId: decodeURIComponent(url.pathname.split("/")[3]), response, url }); return;
      }
      if (request.method === "GET" && url.pathname === "/v1/prototype-source-requests") {
        await handlePrototypeSource({ action: "list", config, prototypeAuthoringService, request, response, url }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/prototype-source-requests") {
        await handlePrototypeSource({ action: "create", config, prototypeAuthoringService, request, response, url }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "read", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/files$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "files", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/draft$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "saveDraft", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-source-requests\/[^/]+\/draft$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "draft", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/session$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "startSession", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/assist$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "assist", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/generate$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "generate", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/accept$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "accept", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/recover$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "recover", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/cancel-attempt$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "cancelAttempt", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/publish$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "publish", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/review$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "review", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/merge$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "merge", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-source-requests\/[^/]+\/close$/.test(url.pathname)) {
        await handlePrototypeSource({ action: "close", config, prototypeAuthoringService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[3]) }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/prototype-landings/preparations") {
        await handlePrototypeLanding({ action: "prepare", config, prototypeLandingService, request, response });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/proposal-target-applications/preparations") {
        await handleProposalTargetApplication({ action: "prepare", config, proposalTargetApplicationService, request, response }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/proposal-target-applications") {
        await handleProposalTargetApplication({ action: "submit", config, proposalTargetApplicationService, request, response }); return;
      }
      if (request.method === "GET" && /^\/v1\/proposal-target-applications\/[^/]+$/.test(url.pathname)) {
        await handleProposalTargetApplication({ action: "read", applicationId: decodeURIComponent(url.pathname.split("/")[3]), config, proposalTargetApplicationService, request, response }); return;
      }
      if (request.method === "POST" && /^\/v1\/proposal-target-applications\/[^/]+\/continue$/.test(url.pathname)) {
        await handleProposalTargetApplication({ action: "continue", applicationId: decodeURIComponent(url.pathname.split("/")[3]), config, proposalTargetApplicationService, request, response }); return;
      }
      if (request.method === "POST" && /^\/v1\/proposal-target-applications\/[^/]+\/cancel$/.test(url.pathname)) {
        await handleProposalTargetApplication({ action: "cancel", applicationId: decodeURIComponent(url.pathname.split("/")[3]), config, proposalTargetApplicationService, request, response }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/prototype-landings") {
        await handlePrototypeLanding({ action: "submit", config, prototypeLandingService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-landings\/[^/]+$/.test(url.pathname)) {
        await handlePrototypeLanding({ action: "read", config, prototypeLandingService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-landings\/[^/]+\/continue$/.test(url.pathname)) {
        await handlePrototypeLanding({ action: "continue", config, prototypeLandingService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-landings\/[^/]+\/cancel$/.test(url.pathname)) {
        await handlePrototypeLanding({ action: "cancel", config, prototypeLandingService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[3]) });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/prototype-maturity/preparations"
      ) {
        await handlePrototypeMaturity({
          action: "prepare",
          config,
          prototypeMaturityService,
          request,
          response,
        });
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/v1/prototype-maturity/requests"
      ) {
        await handlePrototypeMaturity({
          action: "submit",
          config,
          prototypeMaturityService,
          request,
          response,
        });
        return;
      }
      if (
        request.method === "GET" &&
        /^\/v1\/prototype-maturity\/requests\/[^/]+$/.test(url.pathname)
      ) {
        await handlePrototypeMaturity({
          action: "read",
          config,
          prototypeMaturityService,
          request,
          response,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (
        request.method === "POST" &&
        /^\/v1\/prototype-maturity\/requests\/[^/]+\/decisions$/.test(
          url.pathname,
        )
      ) {
        await handlePrototypeMaturity({
          action: "decide",
          config,
          prototypeMaturityService,
          request,
          response,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (
        request.method === "POST" &&
        /^\/v1\/prototype-maturity\/requests\/[^/]+\/continue$/.test(url.pathname)
      ) {
        await handlePrototypeMaturity({
          action: "continue",
          config,
          prototypeMaturityService,
          request,
          response,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }
      if (
        request.method === "POST" &&
        /^\/v1\/prototype-maturity\/requests\/[^/]+\/cancel$/.test(url.pathname)
      ) {
        await handlePrototypeMaturity({
          action: "cancel",
          config,
          prototypeMaturityService,
          request,
          response,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/prototype-closures/preparations") {
        await handlePrototypeClosure({ action: "prepare", config, prototypeClosureService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/prototype-closures/owner-readbacks") {
        await handlePrototypeClosureOwnerReadback({ config, service: prototypeClosureOwnerReadbackService, request, response });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/prototype-closures/requests") {
        await handlePrototypeClosure({ action: "submit", config, prototypeClosureService, request, response });
        return;
      }
      if (request.method === "GET" && /^\/v1\/prototype-closures\/requests\/[^/]+$/.test(url.pathname)) {
        await handlePrototypeClosure({ action: "read", config, prototypeClosureService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-closures\/requests\/[^/]+\/decisions$/.test(url.pathname)) {
        await handlePrototypeClosure({ action: "decide", config, prototypeClosureService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-closures\/requests\/[^/]+\/continue$/.test(url.pathname)) {
        await handlePrototypeClosure({ action: "continue", config, prototypeClosureService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }
      if (request.method === "POST" && /^\/v1\/prototype-closures\/requests\/[^/]+\/cancel$/.test(url.pathname)) {
        await handlePrototypeClosure({ action: "cancel", config, prototypeClosureService, request, response, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/repository-custody/connections") {
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "GitHub connections");
        if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_connections_caller_denied", "GitHub connections are limited to the operator Console.");
        if (url.search) throw new HttpError(400, "repository_connections_query_invalid", "GitHub connections do not accept query parameters.");
        if (!repositoryCustodyService) throw new HttpError(503, "repository_custody_runtime_not_configured", "The repository custody runtime is not configured.");
        sendJson(response, 200, repositoryCustodyService.connections());
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/repository-custody/provider-repository") {
        if (!repositoryCustodyService) throw new HttpError(503, "repository_custody_runtime_not_configured", "The repository custody runtime is not configured.");
        await handleRepositoryProviderLookup({config, repositoryCustodyService, request, response, url});
        return;
      }
      if (
        request.method === "GET" &&
        url.pathname === "/v1/repository-custody/requests"
      ) {
        if (!repositoryCustodyService) {
          throw new HttpError(503, "repository_custody_runtime_not_configured",
            "The repository custody runtime is not configured.");
        }
        await handleRepositoryCustodyList({ config, repositoryCustodyService, request, response, url });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/repository-custody/requests"
      ) {
        if (!repositoryCustodyService) {
          throw new HttpError(
            503,
            "repository_custody_runtime_not_configured",
            "The repository custody runtime is not configured.",
          );
        }
        await handleRepositoryCustodyCommand({
          config,
          repositoryCustodyService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/repository-custody\/requests\/[^/]+\/attachment-note$/.test(url.pathname)
      ) {
        if (!repositoryCustodyService) throw new HttpError(503, "repository_custody_runtime_not_configured", "The repository custody runtime is not configured.");
        await handleRepositoryAttachmentNote({ config, repositoryCustodyService, request, response, url, requestId: decodeURIComponent(url.pathname.split("/")[4]) });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/repository-custody\/requests\/[^/]+$/.test(url.pathname)
      ) {
        if (!repositoryCustodyService) {
          throw new HttpError(
            503,
            "repository_custody_runtime_not_configured",
            "The repository custody runtime is not configured.",
          );
        }
        await handleRepositoryCustodyProjection({
          config,
          repositoryCustodyService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/repository-lifecycle\/reviews\/github\/[1-9][0-9]{0,31}\/(archive-provider|unarchive-provider)$/.test(url.pathname)
      ) {
        const [repositoryId, action] = url.pathname.split("/").slice(-2);
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "Repository lifecycle review");
        if (caller.id !== "governance-operations-console") throw new HttpError(403, "repository_lifecycle_caller_denied", "Use the Console to review changes.");
        if (!repositoryLifecycleService?.review) throw new HttpError(503, "repository_lifecycle_runtime_not_configured", "GitHub archive actions are not enabled.");
        sendJson(response, 200, await repositoryLifecycleService.review(repositoryId, action));
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/v1/repository-lifecycle/requests"
      ) {
        if (!repositoryLifecycleService?.execute) {
          throw new HttpError(
            503,
            "repository_lifecycle_runtime_not_configured",
            "The repository lifecycle runtime is not configured.",
          );
        }
        await handleRepositoryLifecycleCommand({
          config,
          repositoryLifecycleService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/repository-lifecycle\/requests\/[^/]+$/.test(url.pathname)
      ) {
        if (!repositoryLifecycleService) {
          throw new HttpError(503, "repository_lifecycle_runtime_not_configured", "The repository lifecycle runtime is not configured.");
        }
        await handleRepositoryLifecycleProjection({
          config,
          repositoryLifecycleService,
          request,
          requestId: decodeURIComponent(url.pathname.split("/")[4]),
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/repository-lifecycle\/repositories\/[^/]+\/[^/]+$/.test(url.pathname)
      ) {
        if (!repositoryLifecycleService) {
          throw new HttpError(503, "repository_lifecycle_runtime_not_configured", "The repository lifecycle runtime is not configured.");
        }
        const parts = url.pathname.split("/");
        await handleRepositoryLifecycleAudit({
          config,
          provider: decodeURIComponent(parts[4]),
          providerRepositoryId: decodeURIComponent(parts[5]),
          repositoryLifecycleService,
          request,
          response,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/delivery-memberships/projection") {
        await handleCatalogMembership({ membershipService, config, request, response, query: url.searchParams });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/delivery-memberships/mutations") {
        await handleCatalogMembership({ membershipService, config, request, response });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-catalog/projection"
      ) {
        if (!catalogService) {
          throw new CatalogServiceError(
            "backend_projection_failed",
            "The Delivery Catalog runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleCatalogProjection({ catalogService, config, request, response });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-catalog/repository-readiness"
      ) {
        if (!catalogService) {
          throw new CatalogServiceError(
            "repository_readiness_blocked",
            "The Delivery Catalog runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleCatalogRepositoryReadiness({
          catalogService,
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-catalog\/[^/]+\/mutations$/.test(url.pathname)
      ) {
        if (!catalogService) {
          throw new CatalogServiceError(
            "backend_mutation_failed",
            "The Delivery Catalog runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleCatalogMutation({
          catalogItemId: decodeURIComponent(url.pathname.split("/")[3]),
          catalogService,
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-refinement\/[^/]+\/projection$/.test(url.pathname)
      ) {
        if (!refinementService) {
          throw new RefinementServiceError(
            "backend_projection_failed",
            "The governed Refinement runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleRefinementProjection({
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          refinementService,
          request,
          response,
          sourceRef: url.searchParams.get("source_ref"),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-refinement\/[^/]+\/assist$/.test(url.pathname)
      ) {
        if (!refinementService) {
          throw new RefinementServiceError(
            "ai_profile_inactive",
            "The governed Refinement runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleRefinementAssist({
          agentConsoleService,
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          refinementService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-refinement\/[^/]+\/apply$/.test(url.pathname)
      ) {
        if (!refinementService) {
          throw new RefinementServiceError(
            "apply_execution_failed",
            "The governed Refinement runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleRefinementApply({
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          refinementService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-refinement\/[^/]+\/runs\/[^/]+$/.test(url.pathname)
      ) {
        if (!refinementService) {
          throw new RefinementServiceError(
            "run_not_found",
            "Refinement run not found.",
            { correlationId: createCorrelationId(request), statusCode: 404 },
          );
        }
        await handleRefinementRunProjection({
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          refinementService,
          request,
          response,
          runId: decodeURIComponent(url.pathname.split("/")[5]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-design\/[^/]+\/projection$/.test(url.pathname)
      ) {
        if (!workDesignService) {
          throw new WorkDesignServiceError(
            "backend_projection_failed",
            "The governed Work Design runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleWorkDesignProjection({
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
          sourceRef: url.searchParams.get("source_ref"),
          workDesignService,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-design\/[^/]+\/assist$/.test(url.pathname)
      ) {
        if (!workDesignService) {
          throw new WorkDesignServiceError(
            "ai_profile_inactive",
            "The governed Work Design runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleWorkDesignAssist({
          agentConsoleService,
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
          workDesignService,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-design\/[^/]+\/apply$/.test(url.pathname)
      ) {
        if (!workDesignService) {
          throw new WorkDesignServiceError(
            "backend_application_failed",
            "The governed Work Design runtime is not configured.",
            { correlationId: createCorrelationId(request), statusCode: 503 },
          );
        }
        await handleWorkDesignApply({
          config,
          packageId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
          workDesignService,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/platform-operations/catalog"
      ) {
        await handlePlatformOperation({
          action: "catalog",
          config,
          platformOperationService,
          request,
          response,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/platform-operations/history") {
        const caller=authenticateCaller(request,config);
        assertCallerIdentityBound(caller,"Platform operation history");
        if(request.method!=="GET")throw new HttpError(405,"method_not_allowed","History is read-only.");
        if(!platformOperationService?.history)throw new HttpError(503,"platform_history_unavailable","Scoped history is not configured.");
        if([...url.searchParams.keys()].some(key=>!["workspace","limit","cursor"].includes(key)||url.searchParams.getAll(key).length!==1))throw new HttpError(400,"platform_history_query_invalid","Use only workspace, limit and cursor.");
        sendJson(response,200,await platformOperationService.history({callerId:caller.id,workspace:url.searchParams.get("workspace")??"all",limit:Number(url.searchParams.get("limit")??"10"),cursor:url.searchParams.get("cursor")}));return;
      }

      if (request.method === "GET" && url.pathname === "/v1/governed-products") {
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "Governed product readback");
        if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "Product projection is read-only.");
        if (!platformOperationService?.governedProducts) throw new HttpError(503,"governed_products_not_configured","Reviewed product readback is not enabled.");
        const allowed = new Set(["limit","offset","q","maturity","endpoint","product_id"]);
        if ([...url.searchParams.keys()].some(key=>!allowed.has(key)||url.searchParams.getAll(key).length!==1||url.searchParams.get(key).length>200)) throw new HttpError(400,"governed_product_query_invalid","Use bounded singular product filters.");
        for (const name of ["limit","offset"]) {
          const value=url.searchParams.get(name);
          if(value!==null&&(!/^\d{1,5}$/.test(value)||Number(value)<(name==="limit"?1:0)||Number(value)>(name==="limit"?25:10000)))throw new HttpError(400,"governed_product_query_invalid","Product pagination is outside its bounds.");
        }
        if(url.searchParams.has("maturity")&&!["all","fully-governed","platform-integrated","owner-managed"].includes(url.searchParams.get("maturity"))||url.searchParams.has("endpoint")&&!["all","stage","production","unavailable"].includes(url.searchParams.get("endpoint")))throw new HttpError(400,"governed_product_query_invalid","Use a supported product filter.");
        sendJson(response,200,await platformOperationService.governedProducts({callerId:caller.id,query:Object.fromEntries(url.searchParams)}));
        return;
      }

      if (url.pathname === "/v1/dev-integration/profiles" ||
          /^\/v1\/dev-integration\/profiles\/[^/]+$/.test(url.pathname) ||
          url.pathname === "/v1/dev-integration/requests" ||
          /^\/v1\/dev-integration\/requests\/[^/]+$/.test(url.pathname)) {
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "Dev Integration profile");
        const service = platformOperationService?.profileIntegration;
        if (!service) throw new HttpError(503, "dev_integration_not_configured", "The reviewed profile integration is not enabled.");
        if (request.method === "GET" && url.pathname === "/v1/dev-integration/profiles") {
          const query = Object.fromEntries(url.searchParams);
          if ([...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1))
            throw new HttpError(400, "dev_integration_query_invalid", "Profile filters must be singular.");
          sendJson(response, 200, await service.profiles({ callerId: caller.id, query }));
          return;
        }
        if (request.method === "GET" && /^\/v1\/dev-integration\/profiles\/[^/]+$/.test(url.pathname)) {
          if (url.search) throw new HttpError(400, "dev_integration_query_invalid", "Use the exact profile identity for a detail read.");
          sendJson(response, 200, await service.profiles({ callerId: caller.id,
            query: { profile_id: decodeURIComponent(url.pathname.split("/").at(-1)) } }));
          return;
        }
        if (request.method === "POST" && url.pathname === "/v1/dev-integration/requests") {
          sendJson(response, 201, await service.submit({ callerId: caller.id, input: await readJsonBody(request) }));
          return;
        }
        if (request.method === "GET" && url.pathname === "/v1/dev-integration/requests") {
          sendJson(response, 200, await service.listRequests({ callerId: caller.id,
            offset: Number(url.searchParams.get("offset") ?? 0), limit: Number(url.searchParams.get("limit") ?? 20) }));
          return;
        }
        if (request.method === "GET" && /^\/v1\/dev-integration\/requests\/[^/]+$/.test(url.pathname)) {
          sendJson(response, 200, await service.get({ callerId: caller.id, requestId: decodeURIComponent(url.pathname.split("/").at(-1)) }));
          return;
        }
        throw new HttpError(405, "dev_integration_method_invalid", "Only the documented profile operation is admitted.");
      }

      if (request.method === "GET" && url.pathname === "/v1/platform-operations/source-preparations") {
        await handlePlatformOperation({ action: "source-preparation-list",
          config, platformOperationService, request, response, url });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/platform-operations/source-preparations") {
        await handlePlatformOperation({ action: "source-preparation-create",
          config, platformOperationService, request, response, url });
        return;
      }
      if (request.method === "GET" && /^\/v1\/platform-operations\/source-preparations\/[^/]+$/.test(url.pathname)) {
        await handlePlatformOperation({ action: "source-preparation-read", intentId: decodeURIComponent(url.pathname.split("/")[4]),
          config, platformOperationService, request, response, url });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/platform-operations/commands"
      ) {
        await handlePlatformOperation({
          action: "submit",
          config,
          platformOperationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/platform-operations"
      ) {
        await handlePlatformOperation({
          action: "list",
          config,
          platformOperationService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/platform-operations\/[^/]+$/.test(url.pathname)
      ) {
        await handlePlatformOperation({
          action: "read",
          config,
          operationId: decodeURIComponent(url.pathname.split("/")[3]),
          platformOperationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/platform-operations\/[^/]+\/controls$/.test(url.pathname)
      ) {
        await handlePlatformOperation({
          action: "control",
          config,
          operationId: decodeURIComponent(url.pathname.split("/")[3]),
          platformOperationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/orchestration/definitions"
      ) {
        await handleListOrchestrationDefinitions({
          config,
          orchestrationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/orchestration\/definitions\/[^/]+$/.test(url.pathname)
      ) {
        await handleGetOrchestrationDefinition({
          config,
          definitionId: decodeURIComponent(url.pathname.split("/").at(-1)),
          orchestrationService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/orchestration/runs"
      ) {
        await handleStartOrchestrationRun({
          config,
          orchestrationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/orchestration/runs"
      ) {
        await handleListOrchestrationRuns({
          config,
          orchestrationService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/orchestration\/runs\/[^/]+$/.test(url.pathname)
      ) {
        await handleGetOrchestrationRun({
          config,
          orchestrationService,
          request,
          response,
          runId: decodeURIComponent(url.pathname.split("/").at(-1)),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/orchestration\/runs\/[^/]+\/controls$/.test(url.pathname)
      ) {
        await handleControlOrchestrationRun({
          config,
          orchestrationService,
          request,
          response,
          runId: decodeURIComponent(url.pathname.split("/")[4]),
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname ===
          "/v1/orchestration/controlled-proof/executions"
      ) {
        await handleStartControlledProofExecution({
          config,
          orchestrationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/orchestration\/controlled-proof\/executions\/[^/]+$/.test(
          url.pathname,
        )
      ) {
        await handleGetControlledProofExecution({
          config,
          orchestrationService,
          request,
          response,
          runId: decodeURIComponent(url.pathname.split("/").at(-1)),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/orchestration\/controlled-proof\/executions\/[^/]+\/controls$/.test(
          url.pathname,
        )
      ) {
        await handleControlControlledProofExecution({
          config,
          orchestrationService,
          request,
          response,
          runId: decodeURIComponent(url.pathname.split("/")[5]),
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/workflows") {
        await handleWorkflowCatalog({
          config,
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/workflows\/[^/]+$/.test(url.pathname)
      ) {
        await handleWorkflowDescriptor({
          config,
          ideaService,
          request,
          response,
          workflowId: url.pathname.split("/").at(-1),
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/proposals/overview") {
        const caller=authenticateCaller(request,config);
        assertProposalWorkflowConfigured(config);
        assertCallerIdentityBound(caller,"Proposal overview");
        if (caller.id!=="governance-operations-console") throw new HttpError(403,"proposal_overview_denied","Console access required.");
        if ([...url.searchParams.keys()].some(key=>url.searchParams.getAll(key).length!==1))
          throw new HttpError(400,"proposal_overview_query_invalid","Select one overview page.");
        const selection=Object.fromEntries(url.searchParams);
        const correlationId=createCorrelationId(request);
        let result;
        try {
          result=await proposalWorkflowService.getOverview(selection,
            version=>journalReceipts(lifecycleTransitionService,caller.id,correlationId,version),correlationId);
        } catch(error) {
          if ([401,403].includes(error.statusCode)) throw new HttpError(error.statusCode,"proposal_overview_denied","Proposal access denied.");
          throw error;
        }
        sendSourceProjection(response,request,result,()=>({recordRef:"openproject://projects/workspace-proposals",
          sourceOwner:"workspace-proposals",sourceRef:sourceReadViewRef(url,selection),
          sourceRevision:sourceRevisionDigest(result),sourceTimestamp:new Date().toISOString()}));
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/proposals/register") {
        const caller = authenticateCaller(request, config);
        assertProposalWorkflowConfigured(config);
        if ([...url.searchParams.keys()].some(key => !["query", "status", "ingress", "cursor", "view", "first"].includes(key) || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400, "proposal_register_query_invalid", "Select one Proposal search and filter set.");
        const selection = Object.fromEntries(url.searchParams);
        const countMode = request.headers["x-proposal-counts"];
        const includeCounts = countMode === "include";
        if (countMode !== undefined && !(includeCounts && selection.first ||
            countMode === "only" && selection.view === "search" && selection.cursor)) {
          throw new HttpError(400, "proposal_register_query_invalid", "Select a valid Proposal count mode.");
        }
        // Conditional overview and counts use the same authorization as full reads.
        const probe = request.headers["x-proposal-version"];
        const authorized = async read => {
          try { return await read(); }
          catch (error) {
            if ([401,403].includes(error.statusCode)) {
              throw new HttpError(error.statusCode, "proposal_register_denied", "Access to the Proposal register was denied.");
            }
            throw error;
          }
        };
        const stamp = () => authorized(() => proposalWorkflowService.registerVersion?.(caller.id, selection));
        const version = probe && !selection.cursor ? await stamp() : null;
        if (version && version === probe) {
          response.writeHead(204, { "X-Proposal-Version": version, "Cache-Control": "no-store" });
          response.end();
          return;
        }
        const countsOnly = request.headers["x-proposal-counts"] === "only";
        const result = await authorized(() => proposalWorkflowService.getRegister({
          ...selection, ...(countsOnly ? { countsOnly } : {}), ...(includeCounts ? {includeCounts} : {}), callerId:caller.id, correlationId:createCorrelationId(request),
        }));
        // A project timestamp cannot prove a specific visible page is unchanged.
        // Verify its actual rows, links and journal state under current access.
        if (probe && !selection.view) {
          // The row validator is also used by narrow, row-only refreshes.
          // Never suppress an explicit request for a fresh count window.
          const { counts, counts_unavailable, counts_next_cursor, ...visible } = result;
          const tag = sourceRevisionDigest([caller.id, selection, { ...visible, records: result.records.map(row =>
            row.deliveryLink ? { ...row, deliveryLink: { ...row.deliveryLink, observedAt: null } } : row) }]);
          response.setHeader("X-Proposal-Version", tag);
          if (!includeCounts && probe === tag) {
            response.writeHead(204, { "Cache-Control": "no-store" });
            response.end();
            return;
          }
        } else if (probe && !result.next_cursor) {
          const current = await stamp();
          const expected = selection.cursor ? probe : version;
          if (expected && expected !== "check" && current !== expected) {
            throw new HttpError(409, "proposal_register_changed", "Proposals changed. Refresh the list.");
          }
        }
        if (version) response.setHeader("X-Proposal-Version", version);
        sendSourceProjection(response, request, result, () => ({ recordRef: "openproject://projects/workspace-proposals",
          sourceOwner: "workspace-proposals", sourceRef: sourceReadViewRef(url, {...result.selector,cursor:url.searchParams.get("cursor"),view:url.searchParams.get("view"),first:selection.first,counts:countMode}), sourceRevision: sourceRevisionDigest(result), sourceTimestamp: new Date().toISOString() }));
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/proposals\/[^/]+\/projection$/.test(url.pathname)
      ) {
        await handleProposalProjection({
          config,
          proposalId: decodeURIComponent(url.pathname.split("/")[3]),
          proposalWorkflowService,
          request,
          response,
          url,
        });
        return;
      }

      if (request.method === "POST" && /^\/v1\/proposals\/[^/]+\/repository-resolution$/.test(url.pathname)) {
        await handleProposalRepositoryResolution({ config, proposalId: decodeURIComponent(url.pathname.split("/")[3]), proposalWorkflowService,
          request, response });
        return;
      }

      if (request.method === "POST" && /^\/v1\/proposals\/[^/]+\/repository-readiness$/.test(url.pathname)) {
        await handleProposalRepositoryResolution({ config, proposalId: decodeURIComponent(url.pathname.split("/")[3]), proposalWorkflowService,
          request, response, check: true });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/proposals\/[^/]+\/commands$/.test(url.pathname)
      ) {
        await handleProposalCommand({
          config,
          proposalId: decodeURIComponent(url.pathname.split("/")[3]),
          proposalWorkflowService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/proposals\/[^/]+\/handoff\/apply$/.test(url.pathname)
      ) {
        await handleProposalHandoffApplication({
          config,
          intake,
          proposalId: decodeURIComponent(url.pathname.split("/")[3]),
          proposalWorkflowService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/proposals\/[^/]+\/events\/[^/]+$/.test(url.pathname)
      ) {
        await handleProposalEvent({
          config,
          eventId: decodeURIComponent(url.pathname.split("/")[5]),
          proposalId: decodeURIComponent(url.pathname.split("/")[3]),
          proposalWorkflowService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/proposals\/[^/]+\/history$/.test(url.pathname)
      ) {
        await handleProposalHistory({
          config,
          proposalId: decodeURIComponent(url.pathname.split("/")[3]),
          proposalWorkflowService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-ingress/prototype/applications"
      ) {
        await handlePrototypeDeliveryApplicationCreate({
          config,
          intake,
          prototypeDeliveryApplicationService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-ingress\/prototype\/applications\/[^/]+$/.test(
          url.pathname,
        )
      ) {
        await handlePrototypeDeliveryApplicationGet({
          applicationId: decodeURIComponent(url.pathname.split("/").at(-1)),
          config,
          prototypeDeliveryApplicationService,
          request,
          response,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/ideas/capture") {
        await handleCapture({
          config,
          ideaService,
          request,
          response,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/ideas") {
        await handleListIdeas({
          config,
          ideaService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/ideas\/[^/]+$/.test(url.pathname)
      ) {
        await handleGetIdea({
          config,
          ideaService,
          request,
          response,
          ideaId: url.pathname.split("/").at(-1),
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/ideas/lookup") {
        await handleIdeaLookup({
          config,
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/ideas\/[^/]+\/triage$/.test(url.pathname)
      ) {
        await handleIdeaTriage({
          config,
          ideaId: url.pathname.split("/")[3],
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/ideas\/[^/]+\/decision$/.test(url.pathname)
      ) {
        await handleIdeaDecision({
          config,
          ideaId: url.pathname.split("/")[3],
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/ideas\/[^/]+\/consume$/.test(url.pathname)
      ) {
        await handleIdeaConsume({
          intake, config,
          ideaId: url.pathname.split("/")[3],
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/ideas/delivery-closeouts/reconcile"
      ) {
        await handleReconcileIdeaDeliveryCloseouts({
          config,
          ideaService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/ideas\/[^/]+\/closeout$/.test(url.pathname)
      ) {
        await handleIdeaCloseout({
          config,
          ideaId: url.pathname.split("/")[3],
          ideaService,
          request,
          response,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/delivery-activity") {
        const caller = authenticateCaller(request, config);
        assertCallerIdentityBound(caller, "Delivery activity");
        if (!config.deliveryArt?.workSession?.callerOperatorBindings) {
          throw new HttpError(403, "delivery_activity_unbound", "Delivery activity requires an operator binding.");
        }
        const operatorId = deliveryWorkSessionOperatorId(request, config, caller);
        const result = await deliveryHistoryReader.readActivity({ callerId: caller.id, operatorId,
          correlationId: createCorrelationId(request), query: url.searchParams });
        sendSourceProjection(response, request, result, () => ({
          recordRef: "openproject://projects/workspace-delivery-art/activity", sourceOwner: "workspace-delivery-art",
          sourceRef: sourceReadViewRef(url, Object.fromEntries(url.searchParams)),
          sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at,
        }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/delivery-intake/requests") {
        const caller = authenticateCaller(request,config);
        const identity = intakeIdentity(request,config,caller,false);
        const result = await intake.list(url.searchParams,identity);
        sendSourceProjection(response,request,result,()=>({
          recordRef:"oos://delivery-intake/requests", sourceOwner:"operator-orchestration-service",
          sourceRef:sourceReadViewRef(url,Object.fromEntries(url.searchParams)),
          sourceRevision:sourceRevisionDigest(result),sourceTimestamp:new Date().toISOString(),
        }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/delivery-intake/requests") {
        const caller = authenticateCaller(request,config);
        const body = await readJsonBody(request,{canonical:true,maxBytes:MAX_PROTOTYPE_DELIVERY_APPLICATION_BODY_BYTES+1024});
        if (!body?.application || Object.keys(body).some(key=>!["kind","application"].includes(key))) throw new HttpError(400,"intake_invalid","Choose a prepared handoff.");
        if (body?.kind==="proposal") {
          assertProposalWorkflowConfigured(config);
          await submitIntake(request,response,config,intake,caller,"proposal",
            {application:body.application,proposalId:body.application?.proposal_id});
        } else if (body?.kind==="prototype") {
          await submitIntake(request,response,config,intake,caller,"prototype",{request:body.application});
        } else throw new HttpError(400,"intake_invalid","Choose a Proposal or Prototype.");
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/delivery-intake/decisions") {
        const caller = authenticateCaller(request,config);
        const identity = intakeIdentity(request,config,caller);
        const command = await readJsonBody(request,{canonical:true,maxBytes:4096});
        try {
          sendJson(response,200,await intake.decide(command,identity),{cacheControl:"no-store"});
        } finally {
          if (command?.action==="accept") deliveryHistoryReader.invalidateIntake();
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/delivery-intake/register") {
        const caller = authenticateCaller(request, config);
        const result = await deliveryHistoryReader.readRegister({ callerId: caller.id,
          correlationId: createCorrelationId(request), query: url.searchParams });
        sendSourceProjection(response, request, result, () => ({
          recordRef: "openproject://projects/workspace-delivery-art/intake", sourceOwner: "workspace-delivery-art",
          sourceRef: sourceReadViewRef(url, Object.fromEntries(url.searchParams)),
          sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at,
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/delivery-intake/sources") {
        const caller = authenticateCaller(request, config);
        const result = await deliveryHistoryReader.readIntake({ callerId: caller.id,
          correlationId: createCorrelationId(request), cursor: url.searchParams.get("cursor"),
          limit: url.searchParams.get("limit") ?? 20, page: url.searchParams.get("page"), deliveryId: url.searchParams.get("delivery_id"),
          search: url.searchParams.get("search") ?? "", scope: url.searchParams.get("scope") ?? "history" });
        sendSourceProjection(response, request, result, () => ({
          recordRef: "openproject://projects/workspace-delivery-art/intake", sourceOwner: "workspace-delivery-art",
          sourceRef: sourceReadViewRef(url, { cursor: url.searchParams.get("cursor"),
            limit: Number(url.searchParams.get("limit") ?? 20),
            page: url.searchParams.has("page") ? Number(url.searchParams.get("page")) : null,
            delivery_id: url.searchParams.get("delivery_id"), search: url.searchParams.get("search") ?? "", scope: url.searchParams.get("scope") ?? "history" }),
          sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at,
        }));
        return;
      }
      if (request.method === "GET" && /^\/v1\/delivery-initiatives\/[^/]+\/history$/.test(url.pathname)) {
        const caller = authenticateCaller(request, config), deliveryId = url.pathname.split("/")[3];
        const result = await deliveryHistoryReader.readHistory({ callerId: caller.id,
          correlationId: createCorrelationId(request), deliveryId,
          activityPage: Number(url.searchParams.get("activity_page") ?? 1),
          activityLimit: Number(url.searchParams.get("activity_limit") ?? 25) });
        sendSourceProjection(response, request, result, () => ({ recordRef: result.record_ref,
          sourceOwner: "workspace-delivery-art", sourceRevision: sourceRevisionDigest(result), sourceTimestamp: result.projected_at }));
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-initiatives"
      ) {
        await handleListDeliveryInitiatives({
          config,
          deliveryService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/change-control\/commands\/[^/]+$/.test(url.pathname)
      ) {
        const segments = url.pathname.split("/");
        await handleDeliveryChangeCommandRead({
          config, deliveryChangeService, request, response,
          deliveryId: decodeURIComponent(segments[3]),
          commandId: decodeURIComponent(segments[6]),
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/change-control$/.test(url.pathname)
      ) {
        await handleDeliveryChangeProjection({
          config,
          deliveryChangeService,
          deliveryId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/change-control\/commands$/.test(url.pathname)
      ) {
        await handleDeliveryChangeCommand({
          config,
          deliveryChangeService,
          deliveryId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/closeout$/.test(url.pathname)
      ) {
        await handleDeliveryCloseoutProjection({
          config,
          deliveryCloseoutService,
          deliveryId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/closeout\/commands$/.test(url.pathname)
      ) {
        await handleDeliveryCloseoutCommand({
          config,
          deliveryCloseoutService,
          deliveryId: decodeURIComponent(url.pathname.split("/")[3]),
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-session/bootstrap"
      ) {
        await handleDeliverySessionBootstrap({
          config,
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-session/workflow-health"
      ) {
        await handleDeliverySessionWorkflowHealth({
          config,
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-session/quality-pack"
      ) {
        await handleDeliveryProjectQualityPack({
          config,
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/mutation-drafts"
      ) {
        await handleCreateDeliveryMutationDraft({
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/mutation-drafts/validate"
      ) {
        await handleValidateDeliveryMutationDraft({
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/wgcf/mutation-drafts"
      ) {
        await handleCreateWgcfDeliveryMutationDraft({
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/artifacts/validate"
      ) {
        await handleValidateDeliveryArtArtifact({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/artifacts/resolve"
      ) {
        await handleResolveDeliveryArtArtifact({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/delivery-art/architecture-packets/facts") {
        const caller = authenticateCaller(request, config);
        assertDeliveryMutationAuthority(caller);
        assertCallerIdentityBound(caller, "Delivery ART technical plan facts");
        const operatorId = deliveryArtifactOperatorId(request, config, caller);
        const body = await readDeliveryArtJsonBody(request);
        assertObject(body.input, "input");
        sendJson(response, 200, await deliveryArtArtifactService.technicalPlanFacts({
          callerId: caller.id, operatorId, input: body.input,
        }));
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/architecture-packets/draft"
      ) {
        await handleDraftDeliveryArchitecturePacket({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/architecture-packets/persist"
      ) {
        await handlePersistDeliveryArchitecturePacket({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/architecture-packets/current"
      ) {
        await handleGetCurrentDeliveryArchitecturePacket({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        url.pathname === "/v1/delivery-art/lifecycle/capabilities"
      ) {
        await handleGetDeliveryArtLifecycleCapabilities({
          config,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/work-start/draft"
      ) {
        await handleDraftDeliveryWorkStart({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/work-start/evaluate"
      ) {
        await handleEvaluateDeliveryWorkStart({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets"
      ) {
        await handleCreateDeliveryReviewPacket({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-evidence/project"
      ) {
        await handleProjectDeliveryReviewEvidence({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/finalization-drafts"
      ) {
        await handleDraftDeliveryReviewPacketFinalization({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/validate"
      ) {
        await handleValidateDeliveryReviewPacket({
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/readiness"
      ) {
        await handleReadinessDeliveryReviewPacket({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/prepare-finalization"
      ) {
        await handlePrepareDeliveryReviewPacketFinalization({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/operating-readiness"
      ) {
        await handleIssueDeliveryReviewPacketOperatingReadiness({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-art/review-packets/finalize"
      ) {
        await handleFinalizeDeliveryReviewPacket({
          audit,
          config,
          deliveryArtArtifactService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/execution-summary$/.test(url.pathname)
      ) {
        await handleDeliveryExecutionSummary({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/planning$/.test(url.pathname)
      ) {
        await handleDeliveryPlanningSummary({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/pi-objectives$/.test(url.pathname)
      ) {
        await handleDeliveryPiObjectives({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
          url,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/closeout-readiness$/.test(url.pathname)
      ) {
        await handleDeliveryCloseoutReadiness({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/review-pack$/.test(url.pathname)
      ) {
        await handleDeliveryInitiativeReviewPack({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/active-session-packet$/.test(url.pathname)
      ) {
        await handleDeliveryInitiativeActiveSessionPacket({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/evidence-packet$/.test(url.pathname)
      ) {
        await handleDeliveryInitiativeEvidencePacket({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/governance$/.test(url.pathname)
      ) {
        await handleDeliveryInitiativeGovernance({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/system-demo$/.test(url.pathname)
      ) {
        await handleRecordDeliverySystemDemo({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/inspect-and-adapt$/.test(url.pathname)
      ) {
        await handleRecordDeliveryInspectAndAdapt({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/pi-review$/.test(url.pathname)
      ) {
        await handleRecordDeliveryPiReview({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/close$/.test(url.pathname)
      ) {
        await handleCloseDeliveryInitiative({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/plan\/apply$/.test(url.pathname)
      ) {
        await handleDeliveryPlanApply({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-initiatives\/[^/]+\/plan\/repair$/.test(url.pathname)
      ) {
        await handleDeliveryPlanRepair({
          config,
          deliveryId: url.pathname.split("/")[3],
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/continuation-context$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemContinuationContext({
          config,
          deliveryService,
          includeCompletedChildEvidence: url.searchParams.get("include_completed_child_evidence") === "true",
          includeRecordedCompletion: url.searchParams.get("include_completion_record") === "true",
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/status$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemStatus({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v1\/delivery-work-items\/[^/]+\/evidence-packet$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemEvidencePacket({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/complete$/.test(url.pathname)
      ) {
        await handleCompleteDeliveryWorkItem({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/stale-open-close$/.test(url.pathname)
      ) {
        await handleCloseStaleOpenDeliveryWorkItem({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-work-items"
      ) {
        await handleDeliveryWorkItemCreate({
          config,
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v1/delivery-work-items/bulk-update"
      ) {
        await handleDeliveryWorkItemBulkUpdate({
          config,
          deliveryService,
          request,
          response,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/blocker$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemBlocker({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/dependency$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemDependency({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/parking$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemParking({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/move$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemMove({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/delivery-work-items\/[^/]+\/update$/.test(url.pathname)
      ) {
        await handleDeliveryWorkItemUpdate({
          config,
          deliveryService,
          request,
          response,
          workItemId: url.pathname.split("/")[3],
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/v1\/ideas\/[^/]+\/evaluation$/.test(url.pathname)
      ) {
        await handleIdeaEvaluation({
          config,
          ideaId: url.pathname.split("/")[3],
          ideaService,
          request,
          response,
        });
        return;
      }

      throw new HttpError(404, "not_found", "Endpoint not found.");
    } catch (error) {
      if (error instanceof ConsoleSourceAuthorityError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof DeliveryCloseoutServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof DeliveryChangeServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof CatalogServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof RefinementServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof WorkDesignServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof DeliveryArtWorkSessionServiceError) {
        sendJson(response, error.statusCode, error.toResponse());
        return;
      }

      if (error instanceof DeliveryArtSourceExecutorError && [
        "delivery_art_source_realization_worktree_dirty",
        "delivery_art_source_realization_source_drift",
        "delivery_art_source_realization_worktree_missing",
        "delivery_art_source_realization_context_unavailable",
        "delivery_art_source_realization_patch_required",
        "delivery_art_source_realization_patch_line_unavailable",
        "delivery_art_source_realization_patch_limit",
      ].includes(error.code)) {
        sendJson(response, 409, { error: error.code, message: "The source workspace could not confirm the requested baseline." });
        return;
      }

      if (
        error instanceof DeliveryArtLifecycleContextError ||
        error instanceof DeliveryArtLifecycleContextUpstreamError ||
        error instanceof DeliveryArtSourceRealizationError
      ) {
        sendJson(response, error.statusCode, error.toResponse
          ? error.toResponse()
          : {
              error: error.code,
              message: error.message,
              details: error.payload ?? null,
            });
        return;
      }

      if (error instanceof HttpError) {
        sendJson(response, error.statusCode, {
          error: error.code,
          message: error.message,
          details: error.details,
        });
        return;
      }

      if (error instanceof OpenProjectError) {
        sendJson(response, openProjectErrorHttpStatus(error), {
          error: error.errorClass,
          message: error.message,
          details: error.details,
        });
        return;
      }

      if (
        error instanceof OrchestrationContractError ||
        error instanceof ControlledProofContractError
      ) {
        sendJson(response, 400, {
          error: error.code,
          message: error.message,
          details: error.details,
        });
        return;
      }

      if (error instanceof OrchestrationServiceError) {
        sendJson(response, error.statusCode, {
          error: error.code,
          message: error.message,
          details: error.details,
        });
        return;
      }

      if (error instanceof DeliveryArtServiceError) {
        sendJson(response, error.statusCode, {
          error: error.code,
          message: error.message,
          details: error.details,
        });
        return;
      }

      sendJson(response, 500, {
        error: "internal_error",
        message: "Unexpected server error.",
      });
    }
  };
}
