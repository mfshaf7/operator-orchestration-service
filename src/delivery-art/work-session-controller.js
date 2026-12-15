import {
  architectureExecutionPrerequisitesForLandingUnit,
  architectureHumanGatesForLandingUnit,
  architectureLandingUnitId,
  architectureSecurityAcceptanceWorkItemIds,
  buildDeliveryArtLifecycleCompatibilityPlan,
  createDeliveryArtWorkSession,
  createDeliveryArtWorkSessionDecisionDraft,
  deliveryArtWorkDecisionNextAction,
  deliveryArtWorkNextAction,
  deliveryArtWorkSessionState,
  normalizeWorkItemId,
  pendingArchitectureExecutionPrerequisite,
  pendingArchitectureHumanGate,
  validateDeliveryArtWorkSessionDecision,
} from "./work-session.js";
import { deliveryWorkHold } from "../delivery-blocker.js";
import { createDeliveryArtWorkSessionResourceRetirementController } from "./work-session-resource-retirement-controller.js";
import { canonicalDigest, canonicalStringify } from "./canonical-json.js";
import { isDeliveryArtPostMergeAction } from "./lifecycle.js";
import {
  architectureDecisionFingerprint,
  artifactContentDigest,
  DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION,
} from "./contracts.js";
import {
  applicableDeliveryArtConformanceCases,
  DELIVERY_ART_SOURCE_EVIDENCE_KINDS,
  outcomeDeliveryArtConformanceCases,
} from "./review-evidence.js";

const SOURCE_REALIZATION_RECORD = "source-realization.json";
const CLOSED_ART_STATES = new Set(["closed", "done", "retired"]);

export class DeliveryArtWorkSessionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "DeliveryArtWorkSessionError";
    this.code = code;
    this.details = details;
  }
}

function assertAdapter(adapter, methods, name) {
  for (const method of methods) {
    if (typeof adapter?.[method] !== "function") {
      throw new Error(`${name}.${method} is required`);
    }
  }
}

function artifactReference(artifact) {
  return {
    digest: artifact?.integrity?.content_digest,
    uri: artifact?.custody?.uri,
  };
}

function sameArtifactReference(left, right) {
  return Boolean(
    /^sha256:[0-9a-f]{64}$/.test(left?.digest ?? "") &&
    /^sha256:[0-9a-f]{64}$/.test(right?.digest ?? "") &&
    left.digest === right.digest &&
    left.uri === right.uri,
  );
}

function finalizedReviewMatchesLandedSession(packet, session, pr) {
  const unit = packet.landing_unit;
  const repo = unit?.repos?.length === 1 ? unit.repos[0] : null;
  return unit?.evidence_kind === "merged_pr" && unit.decision === session.landing_unit.decision &&
    unit.rollback_boundary === session.landing_unit.rollback_boundary &&
    packet.operator?.id === session.operator.id &&
    canonicalStringify([...packet.covered_work_item_ids].sort()) === canonicalStringify([...session.covered_work_item_ids].sort()) &&
    repo?.repo_name === session.owner_repo && repo.branch === session.landing_unit.branch &&
    repo.base_ref === session.landing_unit.base_ref && repo.pr_url === pr.url &&
    repo.head_commit === pr.head_commit && repo.merge_commit === pr.merge_commit;
}

function preservedMergeReadyReviewPacketProof({ packet, pullRequest, session }) {
  if (
    packet?.artifact_type !== "art_review_packet" ||
    packet.status !== "merge-ready" ||
    packet.finalized_at !== null ||
    packet.readiness?.level !== "merge-ready" ||
    packet.custody?.state !== "durable" ||
    packet.delivery_id !== session.delivery_id ||
    packet.operator?.id !== session.operator.id ||
    canonicalStringify([...(packet.covered_work_item_ids ?? [])].sort()) !==
      canonicalStringify([...session.covered_work_item_ids].sort()) ||
    packet.landing_unit?.evidence_kind !== "open_pr"
  ) {
    return null;
  }
  const repo = (packet.landing_unit.repos ?? []).find(
    (entry) => entry.repo_name === session.owner_repo,
  );
  if (
    !repo ||
    repo.branch !== session.landing_unit.branch ||
    repo.base_ref !== session.landing_unit.base_ref ||
    repo.pr_url !== pullRequest.url ||
    repo.head_commit !== pullRequest.head_commit ||
    repo.merge_commit !== null
  ) {
    return null;
  }
  let contentDigest;
  try {
    contentDigest = artifactContentDigest(packet);
  } catch {
    return null;
  }
  const expectedUri =
    `wgcf://artifacts/delivery-art/sha256/${contentDigest.slice("sha256:".length)}`;
  if (
    packet.integrity?.content_digest !== contentDigest ||
    packet.custody?.uri !== expectedUri
  ) {
    return null;
  }
  return {
    content_digest: contentDigest,
    custody_uri: expectedUri,
    status: packet.status,
  };
}

function sourceObservation(source) {
  return {
    ...source,
    upstream_commit: source.upstream_commit ?? null,
  };
}

function failedVerificationChecks(context, session) {
  const stage = context?.projection?.state;
  const operating = stage === "operating-evidence-retry-required";
  if (!session || (!operating && stage !== "review-evidence-retry-required")) return [];
  const document = context.artifacts?.evidence;
  const revision = operating && context.operating_verification
    ? context.operating_verification.source.head_commit : context.source?.head_commit;
  if (!revision || document?.acquisition?.state !== "blocked" || document.acquisition.source_revision !== revision) return [];

  const collections = operating ? ["runtime_and_live"] : ["tests", "validations", "runtime_and_live", "security_and_trust"];
  return collections.flatMap(key => Array.isArray(document.evidence?.[key]) ? document.evidence[key] : [])
    .filter(check => check?.result === "fail" && typeof check.name === "string" && check.name.trim() &&
      typeof check.summary === "string" && check.summary.trim() && Array.isArray(check.source_revisions) &&
      check.source_revisions.some(source => source?.repo === session.owner_repo && source.commit === revision))
    .slice(0, 24)
    .map(check => ({ name: check.name.trim().slice(0, 160), reason: check.summary.trim().slice(0, 320) }));
}

function resultEnvelope({
  agentSource = null,
  architectureSupersession = null,
  cleanupReceipt = null,
  closeout = null,
  configuredPath = null,
  context = null,
  decisionDraft = null,
  nextAction,
  recoveryReceipt = null,
  resourceManifest = null,
  session = null,
  sourceAccessScope = null,
  state,
  workContract = null,
  workItemId,
}) {
  const projection = context?.projection
    ? Object.fromEntries(
        Object.entries(context.projection).filter(([key]) => key !== "next_action"),
      )
    : null;
  const failedChecks = failedVerificationChecks(context, session);
  return {
    workflow_id: "delivery-art-work-session",
    delivery_id: session?.delivery_id ?? context?.delivery_id ?? null,
    work_item_id: workItemId,
    landing_unit_id: session?.landing_unit_id ?? null,
    session_id: session?.session_id ?? null,
    session_revision: session?.updated_at ?? null,
    ...(session?.covered_work_item_ids
      ? { covered_work_item_ids: [...session.covered_work_item_ids] }
      : decisionDraft?.covered_work_item_ids
        ? { covered_work_item_ids: [...decisionDraft.covered_work_item_ids] }
        : {}),
    state,
    next_action: nextAction,
    ...(agentSource ? { agent_source: agentSource } : {}),
    ...(sourceAccessScope ? { source_access_scope: sourceAccessScope } : {}),
    ...(architectureSupersession
      ? { architecture_supersession: architectureSupersession }
      : {}),
    ...(decisionDraft ? { decision_draft: decisionDraft } : {}),
    ...(cleanupReceipt ? { cleanup_receipt: cleanupReceipt } : {}),
    ...(closeout ? { closeout } : {}),
    ...(configuredPath ? { configured_path: configuredPath } : {}),
    ...(recoveryReceipt ? { recovery_receipt: recoveryReceipt } : {}),
    ...(resourceManifest ? {
      cleanup: {
        attempt: resourceManifest.cleanup.attempt,
        state: resourceManifest.cleanup.state,
        resources: resourceManifest.resources.map((resource) => ({
          last_error: resource.last_error,
          outcome: resource.outcome,
          resource_id: resource.resource_id,
          resource_type: resource.resource_type,
        })),
      },
    } : {}),
    ...(workContract ? { work_contract: workContract } : {}),
    ...(context?.facts ? { facts: context.facts } : {}),
    ...(failedChecks.length ? { failed_verification_checks: failedChecks } : {}),
    ...(projection ? { projection } : {}),
    ...(context?.pull_request ? { pull_request: context.pull_request } : {}),
    ...(context?.operating_verification && nextAction?.code === "acquire-operating-evidence"
      ? { operating_verification: context.operating_verification } : {}),
    ...(context?.source ? { source: sourceObservation(context.source) } : {}),
  };
}

function targetItem(continuation) {
  return continuation?.continuation_context?.target_item ?? null;
}

function recordedWorkHold(continuation) {
  const context = continuation?.continuation_context;
  const target = targetItem(continuation);
  const parents = context?.parent_chain ?? [];
  const scope = [target, ...parents.slice().reverse(), context?.delivery_epic];
  const paused = scope.find(item => deliveryWorkHold(item) === "deferred");
  const blocked = scope.find(item => deliveryWorkHold(item) === "blocked");
  const waiting = scope.find(item => item !== target && deliveryWorkHold(item) === "dependency");
  const item = paused ?? blocked ?? waiting;
  if (!item) return null;
  const label = `${item.type ?? "Work item"} #${item.id}`;
  return {
    workItemId: `work-item-${item.id}`,
    reason: paused ? `${label} is deferred. Review the recorded decision before resuming work.`
      : blocked ? `${label} has a recorded blocker. Review the blocker before starting this work.`
      : `${label} is waiting on prerequisite work.`,
  };
}

function assertWorkScopeOpen(continuation) {
  const hold = recordedWorkHold(continuation);
  if (hold) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_target_blocked", hold.reason, { work_item_id: hold.workItemId },
    );
  }
}

function workScopeHoldAction(hold) {
  return {
    code: "work-scope-held",
    reason: hold.reason,
    authority: "workspace-delivery-art",
    inputs: { work_item_id: hold.workItemId },
  };
}

function workSessionStartAction(continuation, workItemId) {
  const target = targetItem(continuation);
  const hold = recordedWorkHold(continuation);
  if (hold) return workScopeHoldAction(hold);
  if (deliveryWorkHold(target) === "dependency") {
    const dependencies = continuation.continuation_context.dependency_context?.unresolved_dependencies ?? [];
    const names = dependencies.map(item => `${item.type ?? "Work item"} #${item.id}`);
    return {
      code: "work-prerequisites-review-required",
      reason: names.length ? `Waiting for ${names.join(", ")}. Review the work requirements before starting.`
        : "This item is waiting for prerequisite work. Review the work requirements before starting.",
      authority: "workspace-delivery-art",
      ...(dependencies.length === 1 && { inputs: { work_item_id: `work-item-${dependencies[0].id}` } }),
    };
  }
  if (target.ready_contract_satisfied === false && target.ready_contract_missing_fields?.includes("Iteration")) {
    return {
      code: "work-planning-required",
      reason: "This item needs an iteration assignment. Open PI Planning to schedule it before preparing a work session.",
      authority: "workspace-delivery-art",
    };
  }
  return {
    code: "work-session-start-required",
    command: `npm run art -- work start ${workItemId}`,
    reason: "Check the work requirements before starting a session.",
    authority: "operator",
  };
}

function artItemProjection(item) {
  return item
    ? {
        blocked: item.blocked === true,
        dependency_blocked: item.dependency_blocked === true,
        id: `work-item-${item.id}`,
        owner_repo: item.owner_repo ?? null,
        parent_id: item.parent_id ? `work-item-${item.parent_id}` : null,
        pm2_phase: item.pm2_phase ?? null,
        record_ref: item.record_ref ?? null,
        status: item.status ?? null,
        subject: item.subject ?? null,
        target_pi: item.target_pi ?? null,
        type: item.type ?? null,
      }
    : null;
}

export function deliveryArtWorkContractProjection({
  architecture,
  contexts,
  coveredWorkItemIds,
  landingUnitId,
}) {
  const contextByWorkItemId = new Map(
    contexts.map((context) => [context.work_item_id, context]),
  );
  const narrativeItems = coveredWorkItemIds.map((workItemId) => {
    const target = targetItem(contextByWorkItemId.get(workItemId));
    const evaluated = typeof target?.completion_narrative_contract_satisfied ===
      "boolean";
    return {
      evaluated,
      issues: Array.isArray(target?.completion_narrative_contract_issues)
        ? structuredClone(target.completion_narrative_contract_issues)
        : [],
      record_ref: target?.record_ref ?? null,
      satisfied: evaluated
        ? target.completion_narrative_contract_satisfied
        : null,
      work_item_id: workItemId,
    };
  });
  const evidenceOwnerCases = [5, 6].includes(architecture?.schema_version)
    ? typeof landingUnitId === "string" && landingUnitId
      ? ["merge-ready", "operating-ready"].flatMap((targetReadiness) =>
          applicableDeliveryArtConformanceCases(
            architecture,
            coveredWorkItemIds,
            targetReadiness,
            landingUnitId,
          ))
      : []
    : applicableDeliveryArtConformanceCases(
        architecture,
        coveredWorkItemIds,
        "operating-ready",
        landingUnitId,
      );
  const outcomeCases = [5, 6].includes(architecture?.schema_version)
    ? outcomeDeliveryArtConformanceCases(
        architecture,
        coveredWorkItemIds,
        "operating-ready",
      )
    : [];
  const targetReadiness = [...evidenceOwnerCases, ...outcomeCases].some(
    (entry) => entry.target_readiness === "operating-ready",
  )
    ? "operating-ready"
    : "merge-ready";
  const caseProjection = (entry) => ({
    applies_to_work_item_ids: structuredClone(
      entry.applies_to_work_item_ids,
    ),
    ...([5, 6].includes(architecture?.schema_version)
      ? {
          evidence_owner_landing_unit_id:
            entry.evidence_owner_landing_unit_id,
        }
      : {}),
    expected_outcome: entry.expected_outcome,
    fidelity: entry.fidelity,
    id: entry.id,
    target_readiness: entry.target_readiness,
  });
  const conformance = [5, 6].includes(architecture?.schema_version)
    ? {
        evidence_owner_cases: evidenceOwnerCases.map(caseProjection),
        outcome_cases: outcomeCases.map(caseProjection),
        target_readiness: targetReadiness,
      }
    : {
        cases: evidenceOwnerCases.map(caseProjection),
        target_readiness: targetReadiness,
      };
  return {
    schema_version: [5, 6].includes(architecture?.schema_version) ? 2 : 1,
    completion_narrative: {
      blockers: narrativeItems
        .filter((entry) => entry.satisfied === false)
        .map((entry) => ({
          issues: structuredClone(entry.issues),
          work_item_id: entry.work_item_id,
        })),
      items: narrativeItems,
      ready: narrativeItems.every((entry) => entry.evaluated)
        ? narrativeItems.every((entry) => entry.satisfied)
        : null,
    },
    conformance,
  };
}

export function architectureLandingUnitDecisionFingerprint({
  architecture,
  coveredWorkItemIds,
  landingUnitId,
  includeVerification = true,
}) {
  const covered = new Set(coveredWorkItemIds);
  const landingUnit = (architecture?.architecture?.landing_units ?? [])
    .find((entry) => entry?.id === landingUnitId);
  if (!landingUnit) return null;

  const byId = (field) => (left, right) =>
    String(left?.[field] ?? "").localeCompare(String(right?.[field] ?? ""));
  const gates = (architecture.architecture?.required_human_gates ?? [])
    .filter((gate) => gate?.affected_landing_unit_ids?.includes(landingUnitId))
    .map(({ evidence_prerequisite_work_item_ids: _prerequisites, ...gate }) =>
      structuredClone(gate))
    .sort(byId("gate_id"));
  const consumerHandoffs =
    (architecture.architecture?.evidence_receipt_handoffs ?? [])
      .filter((entry) => entry?.consumer_landing_unit_id === landingUnitId)
      .map((entry) => {
        const projected = structuredClone(entry);
        const producerIsGateAuthority = gates.some((gate) =>
          gate.authority_owner_repo === projected.producer &&
          gate.authority_work_item_id === projected.producer_work_item_id);
        if (producerIsGateAuthority) {
          delete projected.producer_landing_unit_id;
        }
        return projected;
      })
      .sort(byId("handoff_id"));
  const cases = (architecture.conformance_plan?.cases ?? [])
    .filter((entry) =>
      entry?.evidence_owner_landing_unit_id === landingUnitId ||
      (entry?.applies_to_work_item_ids ?? []).some((workItemId) =>
        covered.has(workItemId)))
    .map((entry) => structuredClone(entry))
    .sort(byId("id"));

  return canonicalDigest({
    schema_version: architecture.schema_version,
    artifact_type: architecture.artifact_type,
    delivery_id: architecture.delivery_id,
    landing_unit: structuredClone(landingUnit),
    descendant_owner_map:
      (architecture.architecture?.descendant_owner_map ?? [])
        .filter((entry) => covered.has(entry?.work_item_id))
        .map((entry) => structuredClone(entry))
        .sort(byId("work_item_id")),
    work_item_execution_plan:
      (architecture.architecture?.work_item_execution_plan ?? [])
        .filter((entry) => covered.has(entry?.work_item_id))
        .map((entry) => structuredClone(entry))
        .sort(byId("work_item_id")),
    required_human_gates: gates,
    evidence_receipt_handoffs: consumerHandoffs,
    runtime_boundaries:
      (architecture.architecture?.runtime_boundaries ?? [])
        .filter((entry) => entry?.owner_repo === landingUnit.owner_repo)
        .map((entry) => structuredClone(entry))
        .sort(byId("owner_repo")),
    ...(includeVerification ? { conformance_plan: {
      required: architecture.conformance_plan?.required === true,
      cases,
      work_item_dimension_applicability:
        (architecture.conformance_plan?.work_item_dimension_applicability ?? [])
          .filter((entry) => covered.has(entry?.work_item_id))
          .map((entry) => structuredClone(entry))
          .sort(byId("work_item_id")),
    } } : {}),
    decision_status: architecture.decision?.status ?? null,
  });
}

function reviewedOpenSourceCanResume(session, bound, current, source) {
  const pullRequest = source?.pull_request;
  if (pullRequest?.state !== "open" || pullRequest.review?.approved !== true ||
      pullRequest.review.reviewed_head_commit !== pullRequest.head_commit ||
      pullRequest.base_ref !== session.landing_unit.base_ref.replace(/^origin\//, "") ||
      !/^[0-9a-f]{40}$/.test(pullRequest.head_commit ?? "") ||
      source.remote_branch_head !== pullRequest.head_commit || source.worktree_present !== true ||
      source.worktree_head !== pullRequest.head_commit || source.local_branch_head !== pullRequest.head_commit ||
      source.changed_files?.length !== 0) return false;
  const scope = { coveredWorkItemIds: session.covered_work_item_ids };
  if ([bound, current].some(architecture => architectureLandingUnitId({ ...scope, architecture }) !== session.landing_unit_id)) return false;
  const fingerprint = architecture => architectureLandingUnitDecisionFingerprint({
    ...scope, architecture, landingUnitId: session.landing_unit_id, includeVerification: false,
  });
  return fingerprint(bound) === fingerprint(current);
}

export function compatibleWorkSessionArchitecture(session, bound, current) {
  if (architectureDecisionFingerprint(bound) === architectureDecisionFingerprint(current)) return true;
  const scope = { coveredWorkItemIds: session.covered_work_item_ids };
  const fingerprint = architecture => architectureLandingUnitDecisionFingerprint({ ...scope, architecture, landingUnitId: session.landing_unit_id });
  return architectureLandingUnitId({ ...scope, architecture: bound }) === session.landing_unit_id &&
    architectureLandingUnitId({ ...scope, architecture: current }) === session.landing_unit_id &&
    fingerprint(bound) === fingerprint(current);
}

export async function workSessionPristineProof({ store, session, architecture, inspectSource }) {
  const evidence = store.readArtifact(session, session.artifacts.evidence_file);
  const source = await inspectSource(session);
  return {
    current_landing_unit_id: architectureLandingUnitId({ architecture, coveredWorkItemIds: session.covered_work_item_ids }),
    evidence_pristine: canonicalStringify(evidence) === canonicalStringify(evidenceTemplate(session)),
    readiness_receipt_absent: store.readArtifact(session, session.artifacts.readiness_receipt_file) === null,
    review_packet_absent: store.readArtifact(session, session.artifacts.review_packet_file) === null,
    source,
  };
}

export const workSessionCanReconstruct = proof => proof.evidence_pristine &&
  Boolean(proof.current_landing_unit_id) && proof.readiness_receipt_absent &&
  proof.review_packet_absent && proof.source.pristine === true;

export function workSessionSourceOperationPending(record) {
  return ["accepted", "applying", "apply-unknown"].includes(record?.attempts?.at(-1)?.state);
}

function configuredPathAction({ authority, code, inputs = {}, reason }) {
  return {
    authority,
    code,
    inputs,
    reason,
  };
}

function configuredPathBlocker({ authority, code, inputs = {}, reason }) {
  return {
    authority,
    code,
    reason,
    next_action: configuredPathAction({ authority, code, inputs, reason }),
  };
}

function publicConfiguredPathAction(action) {
  if (!action) return null;
  return {
    authority: action.authority,
    code: action.code,
    inputs: structuredClone(action.inputs ?? {}),
    reason: action.reason,
  };
}

function repositoryAdmissionBlocker(admission) {
  return configuredPathBlocker({
    authority: "platform-engineering",
    code: admission?.reason_code ?? "agent_source_repository_projection_unavailable",
    inputs: {
      owner_repo: admission?.owner_repo ?? null,
      platform_definition_revision:
        admission?.authority?.platform_definition_revision ?? null,
      repository_inventory_revision:
        admission?.authority?.inventory_revision ?? null,
    },
    reason: admission?.reason ??
      "Repair the Agent source active-owner projection before source work continues.",
  });
}

function assertContinuation(continuation, workItemId) {
  const target = targetItem(continuation);
  if (
    continuation?.work_item_id !== workItemId ||
    !/^delivery-[1-9][0-9]*$/.test(continuation?.delivery_id ?? "") ||
    !target ||
    `work-item-${target.id}` !== workItemId ||
    !target.owner_repo
  ) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_continuation_invalid",
      `Continuation truth for ${workItemId} is incomplete or inconsistent.`,
    );
  }
  return target;
}

function assertOpenTarget(
  target,
  workItemId,
  { allowDependencyBlocked = false } = {},
) {
  if (CLOSED_ART_STATES.has(String(target.status).toLowerCase())) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_target_closed",
      `${workItemId} is already closed in Workspace Delivery ART.`,
    );
  }
  if (target.blocked || (target.dependency_blocked && !allowDependencyBlocked)) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_target_blocked",
      `${workItemId} is blocked by authoritative ART state.`,
      { target },
    );
  }
}

function assertInternalLandingUnitDependency({
  architecture,
  continuation,
  coveredWorkItemIds,
  workItemId,
}) {
  const target = targetItem(continuation);
  if (!target?.dependency_blocked) return;

  assertOpenTarget(target, workItemId, { allowDependencyBlocked: true });
  const unresolved =
    continuation?.continuation_context?.dependency_context
      ?.unresolved_dependencies;
  let dependencyWorkItemIds = [];
  try {
    if (!Array.isArray(unresolved) || unresolved.length === 0) {
      throw new Error("dependency identity is missing");
    }
    dependencyWorkItemIds = unresolved.map((entry) =>
      normalizeWorkItemId(entry?.id));
  } catch (error) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_target_blocked",
      `${workItemId} has dependency-blocked ART state without complete dependency identity.`,
      { reason: error.message, target },
    );
  }

  const covered = new Set(coveredWorkItemIds);
  const externalDependencyIds = dependencyWorkItemIds.filter(
    (dependencyWorkItemId) => !covered.has(dependencyWorkItemId),
  );
  const selfDependencyIds = dependencyWorkItemIds.filter(
    (dependencyWorkItemId) => dependencyWorkItemId === workItemId,
  );
  const landingUnitId = architectureLandingUnitId({
    architecture,
    coveredWorkItemIds,
  });
  const executionPlan = architecture?.architecture?.work_item_execution_plan
    ?.find((entry) => entry.work_item_id === workItemId);
  const declaredStartOrder = new Set(
    executionPlan?.start_after_work_item_ids ?? [],
  );
  const undeclaredDependencyIds = dependencyWorkItemIds.filter(
    (dependencyWorkItemId) => !declaredStartOrder.has(dependencyWorkItemId),
  );

  if (
    architecture?.schema_version !== DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION ||
    !landingUnitId ||
    externalDependencyIds.length > 0 ||
    selfDependencyIds.length > 0 ||
    undeclaredDependencyIds.length > 0
  ) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_target_blocked",
      `${workItemId} is blocked by an external, ambiguous, or undeclared ART dependency.`,
      {
        external_dependency_work_item_ids: externalDependencyIds,
        landing_unit_id: landingUnitId,
        self_dependency_work_item_ids: selfDependencyIds,
        target,
        undeclared_dependency_work_item_ids: undeclaredDependencyIds,
      },
    );
  }
}

function assertArchitecture(artifact, sessionInput) {
  if (artifact?.schema_version !== DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_architecture_upgrade_required",
      `Work start requires a schema v${DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION} architecture packet; historical packets remain read-only and cannot authorize new work.`,
      {
        current_schema_version: DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION,
        observed_schema_version: artifact?.schema_version ?? null,
      },
    );
  }
  const covered = new Set(artifact?.covered_work_item_ids ?? []);
  if (
    artifact?.artifact_type !== "delivery_art_architecture_packet" ||
    artifact.delivery_id !== sessionInput.deliveryId ||
    artifact.decision?.status !== "architecture-ready" ||
    !sessionInput.coveredWorkItemIds.every((workItemId) => covered.has(workItemId))
  ) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_architecture_invalid",
      "The selected architecture packet does not approve the work-session scope.",
    );
  }
}

function recordedSourceGroup(architecture, workItemId) {
  if (architecture?.schema_version !== DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION ||
      architecture.custody?.state !== "durable" ||
      architecture.decision?.status !== "architecture-ready") return null;
  return (architecture.architecture?.landing_units ?? []).find(
    (unit) => unit.source_backed === true && unit.covered_work_item_ids.includes(workItemId),
  ) ?? null;
}

function resolveRecordedPlan({ architecture, decision, ownerRepo, sourceGroup }) {
  if (artifactReference(architecture).digest !== decision.architecture.artifact_location.recorded_artifact_digest) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_architecture_superseded",
      "The approved Technical Plan changed. Reload the work session and review the current plan.",
    );
  }
  if (!sourceGroup || sourceGroup.owner_repo !== ownerRepo ||
      sourceGroup.id !== decision.landing_unit.id ||
      sourceGroup.id !== architectureLandingUnitId({ architecture, coveredWorkItemIds: decision.covered_work_item_ids })) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_landing_unit_mismatch",
      "Review the complete work scope and repository from the approved Technical Plan.",
    );
  }
  return architecture;
}

function decisionWithArchitectureBindings(decision, architecture) {
  if (!architecture) {
    return decision;
  }
  const landingUnitId = architectureLandingUnitId({
    architecture,
    coveredWorkItemIds: decision.covered_work_item_ids,
  });
  if (!landingUnitId) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_landing_unit_mismatch",
      "The durable architecture packet does not define one exact Landing Unit for this work-session scope.",
    );
  }
  const derived = architectureSecurityAcceptanceWorkItemIds({
    architecture,
    landingUnitId,
  });
  const declared = [
    ...decision.human_gate_work_item_ids.security_acceptance,
  ].sort();
  if (
    declared.length > 0 &&
    (declared.length !== derived.length ||
      declared.some((workItemId, index) => workItemId !== derived[index]))
  ) {
    throw new DeliveryArtWorkSessionError(
      "delivery_art_work_session_security_gate_mismatch",
      "The accepted Security gates do not match the durable architecture packet.",
      { declared, derived },
    );
  }
  return {
    ...decision,
    landing_unit: {
      ...decision.landing_unit,
      id: landingUnitId,
    },
    human_gate_work_item_ids: {
      ...decision.human_gate_work_item_ids,
      security_acceptance: derived,
    },
  };
}

function evidenceTemplate(session) {
  return {
    acquisition: null,
    evidence: {
      changed_surfaces: [],
      tests: [],
      validations: [],
      acceptance_mapping: session.covered_work_item_ids.map((workItemId) => ({
        work_item_id: workItemId,
        evidence_ids: [],
      })),
      runtime_and_live: [],
      security_and_trust: [],
    },
    exceptions: [],
    change_record_refs: [],
  };
}

export function createDeliveryArtWorkSessionController({
  artifactAdapter,
  clock = () => new Date(),
  closeAdapter,
  contextAdapter,
  lifecycleController,
  resourceRetirementCapability = null,
  sourceAdapter,
  store,
} = {}) {
  assertAdapter(contextAdapter, ["continuation"], "contextAdapter");
  assertAdapter(sourceAdapter, [
    "inspectConfiguredPath",
    "inspectPristineSession",
    "inspectPullRequest",
    "mergePullRequest",
    "readArtifact",
    "resolveBase",
    "resolveWorktree",
    "retirePristineSession",
  ], "sourceAdapter");
  assertAdapter(artifactAdapter, [
    "currentArchitecture",
    "draftWorkStart",
    "evaluateWorkStart",
    "persistArchitecture",
    "statuses",
  ], "artifactAdapter");
  assertAdapter(lifecycleController, ["inspect", "reconcile"], "lifecycleController");
  assertAdapter(store, [
    "activateReplacement",
    "assertPreparedReplacement",
    "materializeReplacement",
    "archiveRecoveredSession",
    "artifactPath",
    "nextReplacementId",
    "prepareReplacement",
    "readReplacement",
    "retainLegacySource",
    "listRecoveredSessions",
    "readArtifact",
    "readByAlias",
    "initializeSession",
    "readRecoveryReceiptBySessionId",
    "readRecoveredSessionBySessionId",
    "readDecision",
    "removeSession",
    "withLock",
    "writeArtifact",
    "writeArchitectureSupersessionReceipt",
    "writeDecision",
    "writeDecisionDraft",
    "writeSession",
  ], "store");
  const retirementController =
    createDeliveryArtWorkSessionResourceRetirementController({
      clock,
      sourceAdapter,
      store,
    });

  function recoveredSourceIntentState({
    coveredWorkItemIds,
    deliveryId,
    landingUnit,
  }) {
    const covered = new Set(coveredWorkItemIds);
    const recovered = store.listRecoveredSessions()
      .filter((session) => session.delivery_id === deliveryId)
      .map((session) => ({
        receipt: store.readRecoveryReceiptBySessionId(session.session_id),
        session,
      }));
    const incomplete = recovered.find(({ receipt }) => receipt === null);
    if (incomplete) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_recovery_receipt_missing",
        "A recovered work session is missing its durable recovery receipt.",
        { session_id: incomplete.session.session_id },
      );
    }
    const matchingScope = recovered.filter(({ session }) =>
      session.covered_work_item_ids.some((workItemId) => covered.has(workItemId)));
    const consumedSessionIds = new Set(
      matchingScope.flatMap(({ session }) =>
        (session.landing_unit.supersedes_recoveries ?? [])
          .map((entry) => entry.session_id)),
    );
    const expected = matchingScope
      .filter(({ session }) => !consumedSessionIds.has(session.session_id))
      .map(({ receipt, session }) => ({
        landing_unit_id: session.landing_unit_id,
        recovery_receipt_id: receipt.receipt_id,
        session_id: session.session_id,
      }))
      .sort((left, right) => left.session_id.localeCompare(right.session_id));
    const declared = [...(landingUnit.supersedes_recoveries ?? [])]
      .sort((left, right) => left.session_id.localeCompare(right.session_id));
    return {
      branchReuse: matchingScope.find(({ session }) =>
        session.landing_unit.branch === landingUnit.branch) ?? null,
      declared,
      expected,
      sameIdentity: recovered.find(({ session }) =>
        session.landing_unit_id === landingUnit.id) ?? null,
    };
  }

  function assertRecoveredSourceIntentBoundary(input) {
    const state = recoveredSourceIntentState(input);
    if (state.branchReuse) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_recovery_branch_reuse",
        "A replacement source intent must use a new branch; the recovered branch is retained for audit.",
        {
          branch: input.landingUnit.branch,
          session_id: state.branchReuse.session.session_id,
        },
      );
    }
    if (canonicalStringify(state.declared) !== canonicalStringify(state.expected)) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_recovery_supersession_required",
        "A fresh Landing Unit for recovered ART scope must bind every exact unsuperseded recovery receipt.",
        {
          declared: state.declared,
          expected: state.expected,
        },
      );
    }
    return state;
  }

  async function continuation(workItemId) {
    const value = await contextAdapter.continuation(workItemId);
    assertContinuation(value, workItemId);
    return value;
  }

  async function authorWorkStart(session, architecture) {
    const architectureReference = architecture
      ? artifactReference(architecture)
      : null;
    const draft = await artifactAdapter.draftWorkStart({
      callerId: session.operator.id,
      input: {
        architecture: {
          reference: architectureReference,
          required: session.architecture.required,
        },
        covered_work_item_ids: session.covered_work_item_ids,
        delivery_id: session.delivery_id,
        landing_unit: {
          branch_plan: [{
            base_commit: session.landing_unit.base_commit,
            base_ref: session.landing_unit.base_ref,
            branch: session.landing_unit.branch,
            repo: session.owner_repo,
          }],
          decision: session.landing_unit.decision,
          owner_repos: [session.owner_repo],
          planned_review_packet_ref: session.artifacts.review_packet_file,
          split_reason: session.landing_unit.split_reason,
        },
        operator: {
          decision_source: session.operator.decision_source,
        },
      },
    });
    const evaluated = await artifactAdapter.evaluateWorkStart({
      artifact: draft,
      callerId: session.operator.id,
    });
    if (evaluated.readiness?.level !== "implementation-ready") {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_work_start_blocked",
        "Durable work-start did not reach implementation readiness.",
        evaluated.readiness,
      );
    }
    return evaluated;
  }

  function sessionArtifactsMatchArchitecture(session, architecture) {
    const workStart = store.readArtifact(
      session,
      session.artifacts.work_start_file,
    );
    const architectureReference = artifactReference(architecture);
    if (
      workStart?.architecture?.required !== true ||
      workStart.architecture.packet_digest !== architectureReference.digest ||
      workStart.architecture.packet_ref !== architectureReference.uri
    ) {
      return false;
    }
    const reviewPacket = store.readArtifact(
      session,
      session.artifacts.review_packet_file,
    );
    if (
      reviewPacket !== null &&
      (
        reviewPacket?.work_start?.artifact_digest !==
          workStart?.integrity?.content_digest ||
        reviewPacket?.work_start?.artifact_ref !== workStart?.custody?.uri
      )
    ) {
      return false;
    }
    const readinessReceipt = store.readArtifact(
      session,
      session.artifacts.readiness_receipt_file,
    );
    return reviewPacket !== null || readinessReceipt === null;
  }

  async function architectureBinding(session) {
    if (!session.architecture.required) {
      return { artifact: null, mode: "not-required" };
    }
    const bound = store.readArtifact(
      session,
      session.architecture.artifact_file,
    );
    const current = await artifactAdapter.currentArchitecture(session.delivery_id);
    if (
      current?.artifact_type !== "delivery_art_architecture_packet" ||
      current.delivery_id !== session.delivery_id ||
      current.decision?.status !== "architecture-ready"
    ) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_architecture_current_invalid",
        "The current Delivery architecture is missing, invalid, or not ready.",
      );
    }
    const boundReference = artifactReference(bound);
    const currentReference = artifactReference(current);
    if (sameArtifactReference(boundReference, currentReference)) {
      return sessionArtifactsMatchArchitecture(session, current)
        ? { artifact: bound, mode: "current" }
        : {
            artifact: current,
            bound_architecture: boundReference,
            current_architecture: currentReference,
            mode: "compatible-refresh",
          };
    }
    if (compatibleWorkSessionArchitecture(session, bound, current)) {
      return {
        artifact: current,
        bound_architecture: boundReference,
        current_architecture: currentReference,
        mode: "compatible-refresh",
      };
    }

    const proof = await pristineSessionProof(session, current);
    return {
      artifact: bound,
      bound_architecture: boundReference,
      current_architecture: currentReference,
      current_artifact: current,
      mode: "superseded",
      pristine_proof: proof,
      reconstructable: workSessionCanReconstruct(proof),
      reviewed_source_resumable: reviewedOpenSourceCanResume(session, bound, current, proof.source),
    };
  }

  async function architectureSupersession(session) {
    const binding = await architectureBinding(session);
    return binding.mode === "superseded" ? binding : null;
  }

  async function refreshCompatibleArchitecture(session, binding, beforeRefresh = null) {
    if (binding.mode !== "compatible-refresh") return session;
    const workStart = await authorWorkStart(session, binding.artifact);
    const confirmedCurrent = await artifactAdapter.currentArchitecture(
      session.delivery_id,
    );
    if (!sameArtifactReference(
      artifactReference(binding.artifact),
      artifactReference(confirmedCurrent),
    )) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_architecture_changed",
        "The accepted architecture changed during compatible refresh; retry against the new current packet.",
      );
    }

    if (beforeRefresh) await beforeRefresh();
    store.writeArtifact(
      session,
      session.architecture.artifact_file,
      binding.artifact,
    );
    store.writeArtifact(
      session,
      session.artifacts.work_start_file,
      workStart,
    );
    store.writeArtifact(session, session.artifacts.review_packet_file, null);
    store.writeArtifact(session, session.artifacts.readiness_receipt_file, null);
    const refreshed = {
      ...session,
      updated_at: clock().toISOString(),
    };
    store.writeSession(refreshed);
    return refreshed;
  }

  async function pristineSessionProof(session, architecture) {
    return workSessionPristineProof({ store, session, architecture,
      inspectSource: value => sourceAdapter.inspectPristineSession(value) });
  }

  async function replacePristineSession({
    architecture,
    current,
    kind,
    proof,
    landingUnitId,
    session,
    workItemId,
  }) {
    const replacementOwnerRepo = targetItem(current).owner_repo;
    const base = await sourceAdapter.resolveBase({
      baseRef: session.landing_unit.base_ref,
      ownerRepo: replacementOwnerRepo,
    });
    const decision = decisionWithArchitectureBindings({
      schema_version: 1,
      artifact_type: "delivery_art_work_session_decision",
      work_item_id: workItemId,
      covered_work_item_ids: session.covered_work_item_ids,
      caller_id: session.caller_id,
      operator: session.operator,
      landing_unit: {
        id: landingUnitId,
        decision: session.landing_unit.decision,
        split_reason: session.landing_unit.split_reason,
        base_ref: session.landing_unit.base_ref,
        branch: session.landing_unit.branch,
        rollback_boundary: session.landing_unit.rollback_boundary,
        supersedes_recoveries: session.landing_unit.supersedes_recoveries,
      },
      architecture: { required: true, artifact_location: null },
      human_gate_work_item_ids: { security_acceptance: [] },
    }, architecture);
    const replacement = createDeliveryArtWorkSession({
      architectureFile: "artifacts/architecture.json",
      baseCommit: base.commit,
      clock: () => new Date(Math.max(clock().getTime(), Date.parse(session.updated_at) + 1)),
      continuation: current,
      decision,
    });
    replacement.session_id = store.nextReplacementId(session, replacement.session_id);
    const artifacts = [
      [replacement.architecture.artifact_file, architecture],
      [replacement.artifacts.evidence_file, evidenceTemplate(replacement)],
    ];
    const prior = store.readReplacement(session.session_id);
    const staged = prior?.state === "prepared" && prior.kind === kind &&
      canonicalDigest(prior.previous) === canonicalDigest(session) &&
      canonicalDigest(prior.replacement.landing_unit) === canonicalDigest(replacement.landing_unit) &&
      prior.replacement.session_id === replacement.session_id &&
      prior.replacement.owner_repo === replacement.owner_repo &&
      prior.artifactDigests[0]?.[1] === canonicalDigest(architecture);
    if (!staged) artifacts.push([replacement.artifacts.work_start_file, await authorWorkStart(replacement, architecture)]);
    const confirmedCurrent = await artifactAdapter.currentArchitecture(
      session.delivery_id,
    );
    if (!sameArtifactReference(
      artifactReference(architecture),
      artifactReference(confirmedCurrent),
    )) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_architecture_changed",
        "The accepted architecture changed during reconstruction; retry against the new current packet.",
      );
    }
    return store.withLock(`source-realization:${session.session_id}`, async () => {
      const source = store.readArtifact(session, SOURCE_REALIZATION_RECORD);
      if (workSessionSourceOperationPending(source)) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_source_operation_pending",
          "Resolve the original source operation before rebuilding this session.",
        );
      }
      store.retainLegacySource(session);
      const transition = staged ? prior : store.prepareReplacement(session, replacement, artifacts, kind);
      store.assertPreparedReplacement(transition);
      const resourceManifest = store.readResourceManifest(session);
      const retired = await sourceAdapter.retirePristineSession({
        resources: resourceManifest?.resources ?? [],
        session,
      });
      if (!sameArtifactReference(artifactReference(architecture), artifactReference(await artifactAdapter.currentArchitecture(session.delivery_id)))) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_architecture_changed",
          "The plan changed while the replacement was being prepared. Review the current plan before rebuilding. Your saved draft is retained.",
        );
      }
      const outcome = { proof, resources: retired.outcomes, recorded_at: clock().toISOString() };
      if (kind === "architecture") {
        outcome.receipt = architectureReplacementReceipt({
          transition,
          outcome,
          previousArchitecture: artifactReference(store.readArtifact(session, session.architecture.artifact_file)),
          currentArchitecture: artifactReference(architecture),
        });
        store.writeArchitectureSupersessionReceipt(outcome.receipt);
      }
      return store.activateReplacement(transition, outcome);
    });
  }

  function architectureReplacementReceipt({ transition, outcome, previousArchitecture, currentArchitecture }) {
    const { previous, replacement } = transition;
    const body = {
      schema_version: 1,
      artifact_type: "delivery_art_work_session_architecture_supersession_receipt",
      receipt_id: `architecture-supersession:${previous.session_id}:${currentArchitecture.digest}`,
      delivery_id: replacement.delivery_id,
      landing_unit_id: replacement.landing_unit_id,
      covered_work_item_ids: replacement.covered_work_item_ids,
      operator: replacement.operator,
      superseded_session: {
        architecture: previousArchitecture,
        session_id: previous.session_id,
        session_revision: previous.updated_at,
      },
      replacement_session: {
        architecture: currentArchitecture,
        session_id: replacement.session_id,
        session_revision: replacement.updated_at,
      },
      pristine_proof: outcome.proof,
      resource_outcomes: outcome.resources,
      recorded_at: outcome.recorded_at,
      integrity: { content_digest: null },
    };
    return { ...body, integrity: { content_digest: canonicalDigest(body) } };
  }

  async function replacementResult(transition, workItemId, current = null) {
    const { previous, replacement, kind, outcome } = transition;
    const result = await statusForSession(replacement, workItemId, current);
    if (kind === "architecture") return { ...result, architecture_supersession_receipt: outcome.receipt };
    return {
      ...result,
      source_binding_repair: {
        owner_repo: replacement.owner_repo,
        previous_base_commit: previous.landing_unit.base_commit,
        replacement_base_commit: replacement.landing_unit.base_commit,
        previous_session_revision: previous.updated_at,
        replacement_session_revision: replacement.updated_at,
        pristine_proof: outcome.proof,
        resource_outcomes: outcome.resources,
        recorded_at: outcome.recorded_at,
      },
    };
  }

  async function finalizeReplacement(transition, workItemId, current = null) {
    const result = await replacementResult(transition, workItemId, current);
    store.materializeReplacement(transition);
    return result;
  }

  function supersessionProjection(supersession) {
    return {
      bound_architecture: supersession.bound_architecture,
      current_architecture: supersession.current_architecture,
      pristine_proof: supersession.pristine_proof,
      reconstructable: supersession.reconstructable,
    };
  }

  async function contextsFor(decision, knownContexts = [], architecture = null) {
    const knownByWorkItemId = new Map(
      knownContexts.map((entry) => [entry.work_item_id, entry]),
    );
    const contexts = [];
    for (const workItemId of decision.covered_work_item_ids) {
      const value = knownByWorkItemId.get(workItemId) ??
        await continuation(workItemId);
      assertWorkScopeOpen(value);
      assertOpenTarget(targetItem(value), workItemId, {
        allowDependencyBlocked: true,
      });
      assertInternalLandingUnitDependency({
        architecture,
        continuation: value,
        coveredWorkItemIds: decision.covered_work_item_ids,
        workItemId,
      });
      contexts.push(value);
    }
    const deliveryIds = new Set(contexts.map((entry) => entry.delivery_id));
    const owners = new Set(contexts.map((entry) => targetItem(entry).owner_repo));
    if (deliveryIds.size !== 1 || owners.size !== 1) {
      throw new DeliveryArtWorkSessionError(
        "delivery_art_work_session_landing_unit_inconsistent",
        "One Landing Unit must resolve to one Delivery initiative and one owner repo.",
      );
    }
    return contexts;
  }

  async function evaluateConfiguredPath(
    workItemId,
    { callerId = null, decision = null, knownCurrent = null, operatorId = null } = {},
  ) {
    const current = knownCurrent ?? await continuation(workItemId);
    const target = targetItem(current);
    const parentChain = current.continuation_context?.parent_chain ?? [];
    const parentFeature = parentChain.find((item) => item.type === "Feature") ?? null;
    const initiative = current.continuation_context?.delivery_epic ??
      parentChain.find((item) => item.type === "Epic") ?? null;
    const blockers = [];
    let architecture = null;
    let boundDecision = null;
    let contexts = [];
    let source = null;
    const decisionDraft = decision ?? createDeliveryArtWorkSessionDecisionDraft({
      ...(callerId ? { callerId } : {}),
      continuation: current,
      ...(operatorId ? { operatorId } : {}),
    });

    try {
      assertWorkScopeOpen(current);
      assertOpenTarget(target, workItemId, {
        allowDependencyBlocked: Boolean(decision),
      });
    } catch (error) {
      blockers.push(configuredPathBlocker({
        authority: "workspace-delivery-art",
        code: error.code ?? "art-posture-blocked",
        inputs: { work_item_id: error.details?.work_item_id ?? workItemId },
        reason: error.message,
      }));
    }

    if (!decision) {
      blockers.push(configuredPathBlocker({
        authority: "operator",
        code: "landing-unit-decision-required",
        inputs: { work_item_id: workItemId },
        reason: "Complete and accept the generated Landing Unit decision.",
      }));
    } else {
      const validation = validateDeliveryArtWorkSessionDecision(decision);
      if (!validation.valid || decision.work_item_id !== workItemId) {
        blockers.push(configuredPathBlocker({
          authority: "operator",
          code: "landing-unit-decision-invalid",
          inputs: { work_item_id: workItemId },
          reason: validation.valid
            ? "The Landing Unit decision targets a different work item."
            : `The Landing Unit decision is invalid: ${validation.errors.join("; ")}`,
        }));
      }
    }

    let currentArchitecture = null;
    try {
      currentArchitecture = await artifactAdapter.currentArchitecture(
        current.delivery_id,
      );
    } catch (error) {
      blockers.push(configuredPathBlocker({
        authority: "workspace-governance",
        code: "architecture-packet-required",
        inputs: { delivery_id: current.delivery_id },
        reason: error.message,
      }));
    }

    const sourceGroup = recordedSourceGroup(currentArchitecture, workItemId);
    if (!decision) {
      if (sourceGroup && sourceGroup.owner_repo === target?.owner_repo) {
        decisionDraft.covered_work_item_ids = [...sourceGroup.covered_work_item_ids];
        decisionDraft.landing_unit.id = sourceGroup.id;
        decisionDraft.landing_unit.decision = sourceGroup.covered_work_item_ids.length > 1
          ? "feature_single_landing_unit"
          : "child_isolated_landing_unit";
        decisionDraft.architecture = {
          required: true,
          artifact_location: { recorded_artifact_digest: artifactReference(currentArchitecture).digest },
        };
      }
      decisionDraft.landing_unit.supersedes_recoveries =
        recoveredSourceIntentState({
          coveredWorkItemIds: decisionDraft.covered_work_item_ids,
          deliveryId: current.delivery_id,
          landingUnit: decisionDraft.landing_unit,
        }).expected;
    }

    if (decision && blockers.every((entry) =>
      entry.code !== "landing-unit-decision-invalid")) {
      const currentLandingUnitId = architectureLandingUnitId({
        architecture: currentArchitecture,
        coveredWorkItemIds: decision.covered_work_item_ids,
      });
      if ((sourceGroup || currentLandingUnitId) && decision.architecture.required !== true) {
        blockers.push(configuredPathBlocker({
          authority: "operator",
          code: "architecture-binding-required",
          inputs: {
            architecture_artifact_id: currentArchitecture.artifact_id,
            landing_unit_id: sourceGroup?.id ?? currentLandingUnitId,
          },
          reason: "The current architecture defines this Landing Unit and must be bound to work start.",
        }));
      } else if (decision.architecture.required === true) {
        try {
          const location = decision.architecture.artifact_location;
          architecture = location.recorded_artifact_digest
            ? resolveRecordedPlan({
                architecture: currentArchitecture,
                decision,
                ownerRepo: target?.owner_repo,
                sourceGroup,
              })
            : await sourceAdapter.readArtifact(location);
          assertArchitecture(architecture, {
            coveredWorkItemIds: decision.covered_work_item_ids,
            deliveryId: current.delivery_id,
          });
          if (architecture.custody?.state !== "durable") {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_architecture_not_durable",
              "Work start requires a durable architecture packet.",
            );
          }
          if (!sameArtifactReference(
            artifactReference(architecture),
            artifactReference(currentArchitecture),
          )) {
            if (
              architectureDecisionFingerprint(architecture) !==
                architectureDecisionFingerprint(currentArchitecture) &&
              (
                !currentLandingUnitId ||
                architectureLandingUnitId({
                  architecture,
                  coveredWorkItemIds: decision.covered_work_item_ids,
                }) !== currentLandingUnitId ||
                architectureLandingUnitDecisionFingerprint({
                  architecture,
                  coveredWorkItemIds: decision.covered_work_item_ids,
                  landingUnitId: currentLandingUnitId,
                }) !== architectureLandingUnitDecisionFingerprint({
                  architecture: currentArchitecture,
                  coveredWorkItemIds: decision.covered_work_item_ids,
                  landingUnitId: currentLandingUnitId,
                })
              )
            ) {
              throw new DeliveryArtWorkSessionError(
                "delivery_art_work_session_architecture_superseded",
                "Work start requires the current accepted architecture design.",
              );
            }
            architecture = currentArchitecture;
          }
          boundDecision = decisionWithArchitectureBindings(decision, architecture);
        } catch (error) {
          blockers.push(configuredPathBlocker({
            authority: "workspace-governance",
            code: error.code ?? "architecture-packet-invalid",
            inputs: { delivery_id: current.delivery_id },
            reason: error.message,
          }));
        }
      } else {
        boundDecision = structuredClone(decision);
      }
    }

    if (boundDecision) {
      try {
        contexts = await contextsFor(
          boundDecision,
          [current],
          architecture,
        );
      } catch (error) {
        blockers.push(configuredPathBlocker({
          authority: "workspace-delivery-art",
          code: error.code ?? "art-scope-invalid",
          inputs: { work_item_id: workItemId },
          reason: error.message,
        }));
      }
    }

    let recoveredSourceIntentReady = false;
    if (boundDecision && contexts.length > 0) {
      try {
        assertRecoveredSourceIntentBoundary({
          coveredWorkItemIds: boundDecision.covered_work_item_ids,
          deliveryId: current.delivery_id,
          landingUnit: boundDecision.landing_unit,
        });
        recoveredSourceIntentReady = true;
      } catch (error) {
        blockers.push(configuredPathBlocker({
          authority: "operator-orchestration-service",
          code: error.code ?? "recovered-source-intent-invalid",
          inputs: error.details ?? {},
          reason: error.message,
        }));
      }
    }

    let architectureGateBindings = [];
    let architecturePrerequisiteBindings = { close: [], start: [] };
    if (architecture && boundDecision) {
      const gates = architectureHumanGatesForLandingUnit({
        architecture,
        landingUnitId: boundDecision.landing_unit.id,
      });
      const prerequisites = architectureExecutionPrerequisitesForLandingUnit({
        architecture,
        landingUnitId: boundDecision.landing_unit.id,
      });
      const statusIds = [...new Set([
        ...gates.map((gate) => gate.authority_work_item_id),
        ...prerequisites.start.map((entry) => entry.work_item_id),
        ...prerequisites.close.map((entry) => entry.work_item_id),
      ])];
      try {
        const statuses = statusIds.length > 0
          ? await artifactAdapter.statuses(statusIds)
          : [];
        const statusById = new Map(
          statusIds.map((id, index) => [id, statuses[index]]),
        );
        architectureGateBindings = gates.map((gate) => ({
          gate,
          status: statusById.get(gate.authority_work_item_id),
        }));
        architecturePrerequisiteBindings = {
          close: prerequisites.close.map((entry) => ({
            ...entry,
            status: statusById.get(entry.work_item_id),
          })),
          start: prerequisites.start.map((entry) => ({
            ...entry,
            status: statusById.get(entry.work_item_id),
          })),
        };
        for (const prerequisite of architecturePrerequisiteBindings.start) {
          if (!CLOSED_ART_STATES.has(String(prerequisite.status).toLowerCase())) {
            blockers.push(configuredPathBlocker({
              authority: prerequisite.owner_repo,
              code: "architecture-prerequisite-required",
              inputs: { work_item_id: prerequisite.work_item_id },
              reason: `${prerequisite.work_item_id} must close before implementation starts.`,
            }));
          }
        }
        for (const binding of architectureGateBindings) {
          if (
            binding.gate.blocked_transition === "before_implementation" &&
            !CLOSED_ART_STATES.has(String(binding.status).toLowerCase())
          ) {
            blockers.push(configuredPathBlocker({
              authority: binding.gate.authority_owner_repo,
              code: "architecture-human-gate-required",
              inputs: {
                gate_id: binding.gate.gate_id,
                work_item_id: binding.gate.authority_work_item_id,
              },
              reason: binding.gate.evidence_requirement,
            }));
          }
        }
      } catch (error) {
        blockers.push(configuredPathBlocker({
          authority: "workspace-delivery-art",
          code: "architecture-status-unavailable",
          inputs: { delivery_id: current.delivery_id },
          reason: error.message,
        }));
      }
    }

    const workContract = deliveryArtWorkContractProjection({
      architecture: architecture ?? currentArchitecture,
      contexts: contexts.length > 0 ? contexts : [current],
      coveredWorkItemIds: boundDecision?.covered_work_item_ids ?? [workItemId],
      landingUnitId: boundDecision?.landing_unit?.id ?? null,
    });
    for (const narrativeBlocker of workContract.completion_narrative.blockers) {
      blockers.push(configuredPathBlocker({
        authority: "workspace-delivery-art",
        code: "completion-narrative-repair-required",
        inputs: {
          issues: narrativeBlocker.issues,
          work_item_id: narrativeBlocker.work_item_id,
        },
        reason:
          `${narrativeBlocker.work_item_id} must satisfy its final narrative contract before source work starts: ${narrativeBlocker.issues.join("; ")}`,
      }));
    }

    if (
      boundDecision &&
      contexts.length > 0 &&
      recoveredSourceIntentReady &&
      workContract.completion_narrative.blockers.length === 0
    ) {
      const first = contexts[0];
      const prospectiveSession = {
        covered_work_item_ids: boundDecision.covered_work_item_ids,
        delivery_id: first.delivery_id,
        landing_unit_id: boundDecision.landing_unit.id,
        owner_repo: targetItem(first).owner_repo,
        landing_unit: {
          base_commit: "0".repeat(40),
          base_ref: boundDecision.landing_unit.base_ref,
          branch: boundDecision.landing_unit.branch,
        },
      };
      const evidenceArchitecture = architecture ?? currentArchitecture;
      const evidenceProfileCases = applicableDeliveryArtConformanceCases(
        evidenceArchitecture,
        boundDecision.covered_work_item_ids,
        "merge-ready",
        boundDecision.landing_unit.id,
      );
      try {
        source = await sourceAdapter.inspectConfiguredPath(prospectiveSession, {
          conformanceCases: evidenceProfileCases,
          requiredEvidenceKinds: DELIVERY_ART_SOURCE_EVIDENCE_KINDS,
        });
        if (source.admission?.state === "blocked") {
          blockers.push(repositoryAdmissionBlocker(source.admission));
        } else if (source.base.state !== "ready") {
          blockers.push(configuredPathBlocker({
            authority: prospectiveSession.owner_repo,
            code: "source-base-refresh-required",
            inputs: {
              base_ref: source.base.ref,
              owner_repo: prospectiveSession.owner_repo,
            },
            reason: "The fetched base does not match current provider source truth.",
          }));
        }
        if (source.admission?.state !== "blocked" && source.branch.state !== "available") {
          blockers.push(configuredPathBlocker({
            authority: prospectiveSession.owner_repo,
            code: "source-branch-unavailable",
            inputs: {
              branch: source.branch.name,
              owner_repo: prospectiveSession.owner_repo,
            },
            reason: "The planned branch or worktree already exists.",
          }));
        }
        if (source.admission?.state !== "blocked" && source.owner_repo.state !== "clean") {
          blockers.push(configuredPathBlocker({
            authority: prospectiveSession.owner_repo,
            code: "owner-repo-cleanup-required",
            inputs: {
              changed_files: source.owner_repo.changed_files,
              owner_repo: prospectiveSession.owner_repo,
            },
            reason: "The owner repository has changes outside the planned Landing Unit.",
          }));
        }
        if (source.admission?.state !== "blocked" && source.identity.state !== "ready") {
          const credentialRequired = source.identity.state === "credential-required";
          blockers.push(configuredPathBlocker({
            authority: "platform-engineering",
            code: credentialRequired
              ? "agent-source-credential-required"
              : "agent-source-identity-unavailable",
            inputs: {
              base_commit: source.base.fetched_commit,
              branch: source.branch.name,
              credential_ref: source.runtime.credential_ref,
              landing_unit_id: prospectiveSession.landing_unit_id,
              owner_repo: prospectiveSession.owner_repo,
              profile_id: source.runtime.profile_id,
            },
            reason: credentialRequired
              ? "Deliver the exact non-secret Agent source credential binding before work start."
              : "Repair or activate the admitted Agent source identity before work start.",
          }));
        } else if (
          source.admission?.state !== "blocked" &&
          source.provider.state !== "ready"
        ) {
          blockers.push(configuredPathBlocker({
            authority: "platform-engineering",
            code: "source-provider-capability-required",
            inputs: {
              landing_unit_id: prospectiveSession.landing_unit_id,
              owner_repo: prospectiveSession.owner_repo,
            },
            reason: "The configured provider cannot prove access to the exact owner repository.",
          }));
        }
      } catch (error) {
        blockers.push(configuredPathBlocker({
          authority: prospectiveSession.owner_repo,
          code: error.code ?? "source-path-unavailable",
          inputs: { owner_repo: prospectiveSession.owner_repo },
          reason: error.message,
        }));
      }
    }

    const applicability = architecture?.conformance_plan
      ?.work_item_dimension_applicability
      ?.filter((entry) => boundDecision?.covered_work_item_ids.includes(
        entry.work_item_id,
      )) ?? [];
    const configuredPath = {
      schema_version: 1,
      status: blockers.length === 0 ? "implementation-ready" : "blocked",
      ready: blockers.length === 0,
      art: {
        initiative: artItemProjection(initiative),
        parent_feature: artItemProjection(parentFeature),
        target: artItemProjection(target),
      },
      landing_unit: boundDecision
        ? {
            base_ref: boundDecision.landing_unit.base_ref,
            branch: boundDecision.landing_unit.branch,
            covered_work_item_ids: boundDecision.covered_work_item_ids,
            decision: boundDecision.landing_unit.decision,
            id: boundDecision.landing_unit.id,
            owner_repo: target?.owner_repo ?? null,
            rollback_boundary: boundDecision.landing_unit.rollback_boundary,
            supersedes_recoveries:
              boundDecision.landing_unit.supersedes_recoveries ?? [],
          }
        : {
            base_ref: null,
            branch: null,
            covered_work_item_ids: sourceGroup?.covered_work_item_ids ?? [workItemId],
            decision: null,
            id: sourceGroup?.id ?? architectureLandingUnitId({
              architecture: currentArchitecture,
              coveredWorkItemIds: [workItemId],
            }),
            owner_repo: target?.owner_repo ?? null,
            rollback_boundary: null,
          },
      architecture: {
        artifact_id: currentArchitecture?.artifact_id ?? null,
        content_digest: currentArchitecture?.integrity?.content_digest ?? null,
        custody_state: currentArchitecture?.custody?.state ?? "missing",
        decision_status: currentArchitecture?.decision?.status ?? "missing",
        required: Boolean(sourceGroup || (decision?.architecture?.required ??
          architectureLandingUnitId({
            architecture: currentArchitecture,
            coveredWorkItemIds: [workItemId],
          }))),
        superseded: Boolean(
          architecture && currentArchitecture && !sameArtifactReference(
            artifactReference(architecture),
            artifactReference(currentArchitecture),
          ),
        ),
      },
      source: source ?? {
        admission: { state: "pending-decision" },
        base: { fetched_commit: null, ref: decision?.landing_unit?.base_ref ?? null, remote_commit: null, state: "pending-decision" },
        branch: { local_commit: null, name: decision?.landing_unit?.branch ?? null, remote_commit: null, state: "pending-decision", worktree_present: false },
        identity: { state: "pending-decision" },
        owner_repo: { changed_files: [], name: target?.owner_repo ?? null, state: "pending-decision" },
        provider: { state: "pending-decision" },
        runtime: { credential_ref: null, profile_id: null, secret_values_embedded: false },
      },
      review: {
        human_reviewer_id: source?.identity?.human_reviewer_id ?? null,
        required: true,
      },
      validation: {
        conformance_dimensions: [...new Set(
          applicability.flatMap((entry) => entry.dimension_ids ?? []),
        )].sort(),
        target_readiness: "merge-ready",
      },
      evidence: {
        classes: [
          "acceptance-mapping",
          "changed-surfaces",
          "runtime-and-live",
          "security-and-trust",
          "tests",
          "validations",
        ],
      },
      work_contract: workContract,
      human_gates: architectureGateBindings.map((binding) => ({
        authority: binding.gate.authority_owner_repo,
        blocked_transition: binding.gate.blocked_transition,
        gate_id: binding.gate.gate_id,
        status: binding.status,
        work_item_id: binding.gate.authority_work_item_id,
      })),
      context: {
        budget_posture: "not-evaluated",
        packet_ref: null,
        required: false,
        state: "not-required",
      },
      blockers,
      next_action: blockers[0]?.next_action ?? configuredPathAction({
        authority: "operator-orchestration-service",
        code: "work-session-start-ready",
        inputs: {
          landing_unit_id: boundDecision?.landing_unit.id ?? null,
          work_item_id: workItemId,
        },
        reason: "All configured-path prerequisites are ready for work start.",
      }),
    };
    return {
      architecture,
      configuredPath,
      contexts,
      decision: boundDecision,
      decisionDraft,
      source,
    };
  }

  function paths(session) {
    return {
      architecture: session.architecture.artifact_file
        ? store.artifactPath(session, session.architecture.artifact_file)
        : null,
      evidence: store.artifactPath(session, session.artifacts.evidence_file),
      readiness_receipt: store.artifactPath(
        session,
        session.artifacts.readiness_receipt_file,
      ),
      review_packet: store.artifactPath(
        session,
        session.artifacts.review_packet_file,
      ),
      work_start: store.artifactPath(session, session.artifacts.work_start_file),
    };
  }

  function resourceRetirementActive() {
    return resourceRetirementCapability?.state === "implemented" &&
      resourceRetirementCapability.normal_path === true;
  }

  function cleanupNextAction(workItemId, state) {
    return {
      code: state === "cleanup-blocked"
        ? "cleanup-retry-required"
        : "cleanup-required",
      command: `npm run art -- work close ${workItemId}`,
      reason: state === "cleanup-blocked"
        ? "Terminal cleanup is blocked; retry revalidates only pending or blocked resources."
        : "ART closeout is durable; explicit work close must finish owned resource retirement.",
      authority: "operator-orchestration-service",
    };
  }

  function cleanupResult({ manifest, session, state, workItemId, error }) {
    const nextAction = cleanupNextAction(workItemId, state);
    if (error && manifest?.cleanup.state !== "blocked") {
      nextAction.reason = "Closing this session is blocked. Check the saved cleanup evidence and retry close.";
    } else if (manifest?.cleanup.state === "complete") {
      nextAction.reason = "Resource cleanup finished. Retry close to finish recording the result and retiring the session.";
    }
    return resultEnvelope({
      nextAction,
      resourceManifest: manifest,
      session,
      state,
      workItemId,
    });
  }

  async function completionFollowUp(deliveryId) {
    if (typeof closeAdapter?.followUp === "function") {
      return closeAdapter.followUp({ deliveryId });
    }
    return {
      initiative_disposition: null,
      next_action: {
        code: "initiative-follow-up-required",
        command: `npm run art -- initiative closeout-readiness ${deliveryId} --json`,
        reason: "Durable Landing Unit closeout is complete; initiative follow-up must be read separately.",
        authority: "operator-orchestration-service",
      },
    };
  }

  function terminalCleanupResult(retirement, workItemId, nextAction) {
    if (retirement.state === "cleanup-blocked") {
      return cleanupResult({
        error: retirement.error,
        manifest: retirement.manifest,
        session: retirement.session,
        state: retirement.state,
        workItemId,
      });
    }
    return resultEnvelope({
      cleanupReceipt: retirement.receipt,
      nextAction,
      session: retirement.session,
      state: retirement.state,
      workItemId,
    });
  }

  function assertDurableSessionArtifacts(session) {
    const required = [
      [session.artifacts.work_start_file, "work-start"],
      [session.artifacts.evidence_file, "evidence"],
      ...(session.architecture.required
        ? [[session.architecture.artifact_file, "architecture"]]
        : []),
    ];
    for (const [relativeFile, artifactName] of required) {
      if (!store.readArtifact(session, relativeFile)) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_artifact_missing",
          `The durable ${artifactName} artifact is missing from this work session.`,
          { artifact: artifactName, relative_file: relativeFile },
        );
      }
    }
  }

  async function coveredContexts(session, workItemId, knownCurrent = null) {
    const contexts = [];
    for (const coveredWorkItemId of session.covered_work_item_ids) {
      contexts.push(
        coveredWorkItemId === workItemId && knownCurrent
          ? knownCurrent
          : await continuation(coveredWorkItemId),
      );
    }
    return contexts;
  }

  function coveredScopeClosed(contexts) {
    return contexts.every((entry) =>
      CLOSED_ART_STATES.has(String(targetItem(entry)?.status).toLowerCase()));
  }

  async function statusForSession(session, workItemId, knownCurrent = null) {
    const cleanupReceipt = retirementController.readReceiptBySessionId(
      session.session_id,
    );
    if (cleanupReceipt) {
      // A receipt can precede index repair and removal of this active session.
      return cleanupResult({ manifest: retirementController.readManifest(session),
        session, state: "cleanup-blocked", workItemId });
    }
    const current = knownCurrent ?? await continuation(workItemId);
    const currentContexts = await coveredContexts(session, workItemId, current);
    try {
      assertRecoveredSourceIntentBoundary({
        coveredWorkItemIds: session.covered_work_item_ids,
        deliveryId: session.delivery_id,
        landingUnit: {
          id: session.landing_unit_id,
          ...session.landing_unit,
        },
      });
    } catch (error) {
      return resultEnvelope({
        context: current,
        nextAction: {
          code: error.code ?? "recovered-source-intent-invalid",
          command: `npm run art -- item continuation ${workItemId}`,
          reason: error.message,
          authority: "operator-orchestration-service",
        },
        session,
        state: "blocked",
        workItemId,
      });
    }
    if (coveredScopeClosed(currentContexts)) {
      if (resourceRetirementActive()) {
        const manifest = retirementController.readManifest(session);
        const state = session.state === "cleanup-blocked"
          ? "cleanup-blocked"
          : "cleanup-required";
        return cleanupResult({ manifest, session, state, workItemId });
      }
      const followUp = await completionFollowUp(session.delivery_id);
      return resultEnvelope({
        context: current,
        nextAction: followUp.next_action,
        session,
        state: "closed",
        workItemId,
      });
    }

    assertDurableSessionArtifacts(session);

    const architectureState = await architectureBinding(session);
    const supersession = architectureState.mode === "superseded"
      ? architectureState
      : null;
    const architecture = architectureState.artifact;
    const workContract = deliveryArtWorkContractProjection({
      architecture,
      contexts: currentContexts,
      coveredWorkItemIds: session.covered_work_item_ids,
      landingUnitId: session.landing_unit_id,
    });
    if (supersession) {
      const pullRequest = supersession.pristine_proof.source?.pull_request;
      const reviewedMerge = pullRequest?.state === "merged" && typeof artifactAdapter.findFinalizedReviewPacket === "function";
      return resultEnvelope({
        architectureSupersession: supersessionProjection(supersession),
        context: { ...current, pull_request: pullRequest },
        nextAction: supersession.reconstructable
          ? {
              code: "architecture-reconstruction-required",
              command: `npm run art -- work reconstruct ${workItemId}`,
              reason:
                "The work session is pristine but bound to a superseded architecture packet.",
              authority: "operator",
            }
          : supersession.reviewed_source_resumable
            ? {
              code: "architecture-reviewed-source-refresh-required",
              reason: "The reviewed source is unchanged. Apply the new verification plan to this same pull request.",
              authority: "operator-orchestration-service",
            } : reviewedMerge
            ? {
              code: "architecture-reviewed-closeout-required",
              reason: "The original pull request is merged. Finish using its finalized review and the original work scope.",
              authority: "operator-orchestration-service",
            } : {
              code: "architecture-recovery-required",
              command: `npm run art -- item continuation ${workItemId}`,
              reason:
                "The work session has activity and cannot be rebound to the current architecture.",
              authority: "operator-orchestration-service",
            },
        session,
        state: "architecture-superseded",
        workContract,
        workItemId,
      });
    }
    if (architectureState.mode === "compatible-refresh") {
      return resultEnvelope({
        context: current,
        nextAction: {
          code: "architecture-compatible-refresh-required",
          command: `npm run art -- work continue ${workItemId}`,
          reason:
            "The active Landing Unit design is unchanged; refresh its durable architecture and work-start bindings before continuing.",
          authority: "operator-orchestration-service",
        },
        session,
        sourceAccessScope: currentSourceAccessScope(session, architecture),
        state: "architecture-refresh-required",
        workContract,
        workItemId,
      });
    }

    const architectureGates = architectureHumanGatesForLandingUnit({
      architecture,
      landingUnitId: session.landing_unit_id,
    });
    const architecturePrerequisites =
      architectureExecutionPrerequisitesForLandingUnit({
        architecture,
        landingUnitId: session.landing_unit_id,
      });
    const securityIds = session.human_gate_work_item_ids.security_acceptance;
    const statusIds = [...new Set([
      ...architectureGates.map((gate) => gate.authority_work_item_id),
      ...architecturePrerequisites.start.map((entry) => entry.work_item_id),
      ...architecturePrerequisites.close.map((entry) => entry.work_item_id),
      ...securityIds,
    ])];
    const statuses = statusIds.length > 0
      ? await artifactAdapter.statuses(statusIds)
      : [];
    const statusById = new Map(
      statusIds.map((workItemId, index) => [workItemId, statuses[index]]),
    );
    const architectureGateBindings = architectureGates.map((gate) => ({
      gate,
      status: statusById.get(gate.authority_work_item_id),
    }));
    const architecturePrerequisiteBindings = {
      close: architecturePrerequisites.close.map((entry) => ({
        ...entry,
        status: statusById.get(entry.work_item_id),
      })),
      start: architecturePrerequisites.start.map((entry) => ({
        ...entry,
        status: statusById.get(entry.work_item_id),
      })),
    };
    const implementationPrerequisite =
      pendingArchitectureExecutionPrerequisite({
        bindings: architecturePrerequisiteBindings,
      });
    if (implementationPrerequisite) {
      return resultEnvelope({
        context: current,
        nextAction: {
          code: "architecture-prerequisite-required",
          inputs: { work_item_id: implementationPrerequisite.work_item_id },
          command:
            `npm run art -- item continuation ${implementationPrerequisite.work_item_id}`,
          reason:
            `${implementationPrerequisite.work_item_id} must close before this Landing Unit can begin implementation.`,
          authority: implementationPrerequisite.owner_repo,
        },
        session,
        state: "blocked",
        workContract,
        workItemId,
      });
    }
    const implementationGate = pendingArchitectureHumanGate({
      bindings: architectureGateBindings,
      targetReadiness: workContract.conformance.target_readiness,
    });
    if (implementationGate) {
      return resultEnvelope({
        context: current,
        nextAction: {
          code: "architecture-human-gate-required",
          inputs: { work_item_id: implementationGate.gate.authority_work_item_id, gate_id: implementationGate.gate.gate_id },
          command:
            `npm run art -- item continuation ${implementationGate.gate.authority_work_item_id}`,
          reason:
            `${implementationGate.gate.evidence_requirement} (${implementationGate.gate.blocked_transition})`,
          authority: implementationGate.gate.authority_owner_repo,
        },
        session,
        state: "blocked",
        workContract,
        workItemId,
      });
    }

    const scopeHold = currentContexts.filter(entry =>
      !CLOSED_ART_STATES.has(String(targetItem(entry)?.status).toLowerCase()),
    ).map(recordedWorkHold).find(Boolean);
    const repoRoot = await sourceAdapter.resolveWorktree(session);
    if (!repoRoot) {
      if (scopeHold) return resultEnvelope({
        context: current, nextAction: workScopeHoldAction(scopeHold), session, state: "blocked", workContract, workItemId,
      });
      const source = await sourceAdapter.inspectPristineSession(session);
      if (source.pristine === true && source.base_commit_available === false) {
        return resultEnvelope({
          context: current,
          nextAction: {
            code: "source-binding-reconstruction-required",
            command: `npm run art -- work reconstruct ${workItemId}`,
            reason:
              "The pristine session base does not exist in its current owner repo and must be rebound before source work starts.",
            authority: "operator-orchestration-service",
          },
          session,
          state: "blocked",
          workContract,
          workItemId,
        });
      }
      return resultEnvelope({
        context: current,
        nextAction: {
          code: "source-worktree-required",
          command: `npm run art -- work continue ${workItemId}`,
          reason:
            "Durable work-start is ready; reconstruct the planned source worktree before implementation.",
          authority: session.owner_repo,
        },
        session,
        sourceAccessScope: currentSourceAccessScope(session, architecture),
        state: "implementation-ready",
        workContract,
        workItemId,
      });
    }

    const plan = buildDeliveryArtLifecycleCompatibilityPlan({
      artifactPath: (relativeFile) => store.artifactPath(session, relativeFile),
      repoRoot,
      session,
    });
    const inspected = await lifecycleController.inspect(plan);
    const securityStatuses = securityIds.map((workItemId) =>
      statusById.get(workItemId));
    const agentSource = typeof sourceAdapter.inspectAgentSource === "function"
      ? await sourceAdapter.inspectAgentSource(session)
      : null;
    const pullRequest = inspected.projection?.gate === "source-merge"
      ? await sourceAdapter.inspectPullRequest(session)
      : inspected.pull_request;
    const context = {
      ...inspected,
      agent_source: agentSource,
      pull_request: pullRequest,
      repo_root: repoRoot,
      session,
    };
    // A hold pauses source advancement. Readback and completion of an
    // already merged revision use the original verification and closeout gates.
    if (scopeHold && context.facts?.pull_request !== "merged" && context.pull_request?.state !== "merged") {
      return resultEnvelope({
        context, nextAction: workScopeHoldAction(scopeHold), session, state: "blocked", workContract, workItemId,
      });
    }
    const pendingPrerequisite = pendingArchitectureExecutionPrerequisite({
      bindings: architecturePrerequisiteBindings,
      context,
    });
    const pendingGate = pendingArchitectureHumanGate({
      bindings: architectureGateBindings,
      context,
      targetReadiness: workContract.conformance.target_readiness,
    });
    const nextAction = deliveryArtWorkNextAction({
      artifactPaths: paths(session),
      context,
      pendingArchitectureGate: pendingGate,
      pendingArchitecturePrerequisite: pendingPrerequisite,
      securityStatuses,
      workItemId,
    });
    return resultEnvelope({
      agentSource,
      context,
      nextAction,
      session,
      sourceAccessScope: ["agent-source-credential-required", "source-work-required", "agent-source-publish-required"].includes(nextAction.code)
        ? currentSourceAccessScope(session, architecture) : null,
      state: pendingGate || pendingPrerequisite
        ? "blocked"
        : deliveryArtWorkSessionState(inspected.projection),
      workContract,
      workItemId,
    });
  }

  async function start(
    workItemIdInput,
    { callerId = null, decision = null, decisionPath = null, operatorId = null } = {},
  ) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      const existing = store.readByAlias(workItemId);
      if (existing) {
        return statusForSession(existing, workItemId);
      }
      const current = await continuation(workItemId);
      if (decision && decisionPath) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_decision_ambiguous",
          "Supply a decision object or decision path, not both.",
        );
      }
      if (!decision && !decisionPath) {
        const evaluation = await evaluateConfiguredPath(workItemId, {
          callerId,
          knownCurrent: current,
          operatorId,
        });
        const prerequisiteBlocker = evaluation.configuredPath.blockers.find(
          (entry) => entry.code !== "landing-unit-decision-required",
        );
        if (prerequisiteBlocker) {
          return resultEnvelope({
            configuredPath: evaluation.configuredPath,
            context: current,
            decisionDraft: evaluation.decisionDraft,
            nextAction: publicConfiguredPathAction(prerequisiteBlocker.next_action),
            state: "blocked",
            workItemId,
          });
        }
        const draftPath = store.writeDecisionDraft(
          workItemId,
          evaluation.decisionDraft,
        );
        return resultEnvelope({
          configuredPath: evaluation.configuredPath,
          context: current,
          decisionDraft: evaluation.decisionDraft,
          nextAction: deliveryArtWorkDecisionNextAction({
            decisionPath: draftPath,
            workItemId,
          }),
          state: "decision-required",
          workItemId,
        });
      }

      const candidateDecision = decision
        ? structuredClone(decision)
        : store.readDecision(decisionPath);
      const evaluation = await evaluateConfiguredPath(workItemId, {
        callerId,
        decision: candidateDecision,
        knownCurrent: current,
        operatorId,
      });
      if (!evaluation.configuredPath.ready) {
        return resultEnvelope({
          configuredPath: evaluation.configuredPath,
          context: current,
          nextAction: publicConfiguredPathAction(
            evaluation.configuredPath.next_action,
          ),
          state: "blocked",
          workItemId,
        });
      }
      const acceptedDecision = store.writeDecision(
        workItemId,
        evaluation.decision,
      );
      const startAcceptedDecision = async () => {
        assertRecoveredSourceIntentBoundary({
          coveredWorkItemIds: acceptedDecision.covered_work_item_ids,
          deliveryId: current.delivery_id,
          landingUnit: acceptedDecision.landing_unit,
        });
        const existingSessions = [
          acceptedDecision.landing_unit.id,
          ...acceptedDecision.covered_work_item_ids,
        ]
          .map((alias) => store.readByAlias(alias))
          .filter(Boolean);
        const uniqueSessions = new Map(
          existingSessions.map((session) => [session.session_id, session]),
        );
        if (uniqueSessions.size > 1) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_alias_ambiguous",
            "The accepted Landing Unit overlaps more than one active work session.",
            { session_ids: [...uniqueSessions.keys()].sort() },
          );
        }
        if (uniqueSessions.size === 1) {
          return statusForSession(uniqueSessions.values().next().value, workItemId);
        }
        const architecture = evaluation.architecture;
        const boundDecision = acceptedDecision;
        const first = evaluation.contexts[0];
        const baseCommit = evaluation.source.base.fetched_commit;

        const session = createDeliveryArtWorkSession({
          architectureFile: acceptedDecision.architecture.required
            ? "artifacts/architecture.json"
            : null,
          baseCommit,
          clock,
          continuation: first,
          decision: boundDecision,
        });
        const baseSessionId = session.session_id;
        let generation = 0;
        while (true) {
          const priorSession = store.readRecoveredSessionBySessionId(session.session_id);
          if (!priorSession && !store.readReplacement(session.session_id) && !store.readPredecessor?.(session)) break;
          if (priorSession?.landing_unit.branch === session.landing_unit.branch) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_recovery_branch_reuse",
              "A replacement session must use a new branch; the archived branch is retained for audit.",
            );
          }
          generation += 1;
          session.session_id = `${baseSessionId}:r${generation}`;
        }
        const evaluated = await authorWorkStart(session, architecture);
        store.initializeSession(session, [
          ...(architecture ? [[session.architecture.artifact_file, architecture]] : []),
          [session.artifacts.evidence_file, evidenceTemplate(session)],
          [session.artifacts.work_start_file, evaluated],
        ]);
        return statusForSession(session, workItemId, first);
      };
      return store.withLock(
        "delivery-art-work-session-start",
        startAcceptedDecision,
      );
    });
  }

  async function preflight(
    workItemIdInput,
    { callerId = null, decision = null, operatorId = null } = {},
  ) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    const existing = store.readByAlias(workItemId);
    if (existing) {
      return statusForSession(existing, workItemId);
    }
    const current = await continuation(workItemId);
    const evaluation = await evaluateConfiguredPath(workItemId, {
      callerId,
      decision,
      knownCurrent: current,
      operatorId,
    });
    return resultEnvelope({
      configuredPath: evaluation.configuredPath,
      context: current,
      ...(!decision ? { decisionDraft: evaluation.decisionDraft } : {}),
      nextAction: publicConfiguredPathAction(
        evaluation.configuredPath.next_action,
      ),
      state: evaluation.configuredPath.status,
      workItemId,
    });
  }

  function credentialArchitectureScope(architecture, decision) {
    return architecture ? architectureLandingUnitDecisionFingerprint({
      architecture, coveredWorkItemIds: decision.covered_work_item_ids,
      landingUnitId: decision.landing_unit.id,
    }) : null;
  }

  function credentialStartDigest({ decision, ownerRepo, baseCommit, architectureScope }) {
    return canonicalDigest({ decision, owner_repo: ownerRepo, base_commit: baseCommit, architecture_scope_digest: architectureScope });
  }

  function sourceAccessWorkItemId(session) {
    const covered = canonicalDigest([...session.covered_work_item_ids].sort());
    for (const workItemId of session.covered_work_item_ids) {
      const decision = store.readAcceptedDecision?.(workItemId);
      if (decision?.work_item_id === workItemId &&
          decision.caller_id === session.caller_id && decision.operator.id === session.operator.id &&
          canonicalDigest([...decision.covered_work_item_ids].sort()) === covered) return workItemId;
    }
    return session.covered_work_item_ids[0];
  }

  function currentSourceDecision(session, architecture) {
    const { base_commit: _baseCommit, ...landingUnit } = session.landing_unit;
    return {
      schema_version: 1,
      artifact_type: "delivery_art_work_session_decision",
      work_item_id: sourceAccessWorkItemId(session),
      covered_work_item_ids: session.covered_work_item_ids,
      caller_id: session.caller_id,
      operator: session.operator,
      landing_unit: { id: session.landing_unit_id, ...landingUnit },
      architecture: {
        required: session.architecture.required,
        artifact_location: architecture ? { recorded_artifact_digest: artifactReference(architecture).digest } : null,
      },
      human_gate_work_item_ids: session.human_gate_work_item_ids,
    };
  }

  function currentSourceAccessScope(session, architecture) {
    const decision = currentSourceDecision(session, architecture);
    return {
      work_item_ref: decision.work_item_id,
      source_start_digest: credentialStartDigest({
        decision,
        ownerRepo: session.owner_repo,
        baseCommit: session.landing_unit.base_commit,
        architectureScope: credentialArchitectureScope(architecture, decision),
      }),
    };
  }

  async function sourceCredentialPlan(session, { decision, architectureScope, snapshotDigest, proof }) {
    if (typeof sourceAdapter.inspectSourceCredentialBinding !== "function") {
      throw new DeliveryArtWorkSessionError("delivery_art_source_identity_metadata_unavailable", "The admitted source identity metadata adapter is unavailable.");
    }
    const identity = await sourceAdapter.inspectSourceCredentialBinding(session);
    return {
      subject: { kind: "delivery", work_item_ref: decision.work_item_id, snapshot_digest: snapshotDigest },
      source_start_digest: credentialStartDigest({ decision, ownerRepo: session.owner_repo, baseCommit: session.landing_unit.base_commit, architectureScope }),
      repository: identity.repository, repository_id: identity.repository_id, installation_id: identity.installation_id,
      landing_unit_id: session.landing_unit_id, branch: session.landing_unit.branch,
      fetched_base: session.landing_unit.base_commit, human_reviewer_id: identity.human_reviewer_id,
      session_id: session.session_id ?? null,
      proof: { ...(proof ?? { decision: structuredClone(decision), architecture_scope_digest: architectureScope }),
        rotate_before_expiry_seconds: identity.rotate_before_expiry_seconds },
    };
  }

  async function prepareSourceCredential(workItemIdInput, { callerId, operatorId, decision = null } = {}) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    const existing = store.readByAlias(workItemId);
    if (existing) {
      return verifySourceCredential(workItemId, { callerId, operatorId, decision, prepareCurrent: true });
    }
    const evaluation = await evaluateConfiguredPath(workItemId, { callerId, decision, operatorId });
    const blockers = evaluation.configuredPath.blockers.filter(entry => entry.code !== "agent-source-credential-required");
    if (blockers.length > 0 || !evaluation.decision || !evaluation.source?.base?.fetched_commit) {
      throw new DeliveryArtWorkSessionError("delivery_art_source_credential_start_blocked", "Resolve the actual source-start prerequisites before preparing credentials.", { blockers });
    }
    if (evaluation.decision.caller_id !== callerId || evaluation.decision.operator.id !== operatorId) {
      throw new DeliveryArtWorkSessionError("delivery_art_source_credential_identity_mismatch", "Source-start decision does not bind the authenticated caller and accountable operator.");
    }
    const first = evaluation.contexts[0];
    return sourceCredentialPlan({
      owner_repo: targetItem(first).owner_repo, landing_unit_id: evaluation.decision.landing_unit.id,
      landing_unit: { branch: evaluation.decision.landing_unit.branch, base_commit: evaluation.source.base.fetched_commit },
    }, {
      decision: evaluation.decision,
      architectureScope: credentialArchitectureScope(evaluation.architecture, evaluation.decision),
      snapshotDigest: canonicalDigest(evaluation.contexts),
    });
  }

  async function verifySourceCredential(workItemIdInput, { callerId, operatorId, decision, record = null, prepareCurrent = false } = {}) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    const session = store.readByAlias(workItemId);
    if (!session) return prepareSourceCredential(workItemId, { callerId, operatorId, decision });
    const current = await continuation(workItemId);
    assertOpenTarget(targetItem(current), workItemId, { allowDependencyBlocked: true });
    const binding = await architectureBinding(session);
    if (binding.mode === "superseded") throw new DeliveryArtWorkSessionError("delivery_art_source_credential_start_superseded", "The source session architecture has been superseded.");
    if (prepareCurrent) decision = currentSourceDecision(session, binding.artifact);
    const validation = validateDeliveryArtWorkSessionDecision(decision);
    const same = validation.valid && session.caller_id === callerId && session.operator.id === operatorId &&
      decision.caller_id === callerId && decision.operator.id === operatorId &&
      decision.work_item_id === workItemId && decision.landing_unit.id === session.landing_unit_id &&
      targetItem(current).owner_repo === session.owner_repo &&
      canonicalDigest([...decision.covered_work_item_ids].sort()) === canonicalDigest([...session.covered_work_item_ids].sort()) &&
      ["base_ref", "branch", "decision", "split_reason", "rollback_boundary"].every(key => decision.landing_unit[key] === session.landing_unit[key]);
    if (!same) throw new DeliveryArtWorkSessionError("delivery_art_source_credential_session_mismatch", "Source credential intent does not match the actual canonical work session.");
    return sourceCredentialPlan(session, {
      decision, architectureScope: credentialArchitectureScope(binding.artifact, decision),
      snapshotDigest: record?.source_intent.subject.snapshot_digest ?? canonicalDigest(current),
      proof: record?.proof,
    });
  }

  async function status(workItemIdInput) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    const session = store.readByAlias(workItemId);
    if (session) {
      return statusForSession(session, workItemId);
    }
    const current = await continuation(workItemId);
    const target = targetItem(current);
    const closed = CLOSED_ART_STATES.has(String(target.status).toLowerCase());
    if (closed) {
      const receipts = store.readCleanupReceiptsByAlias(workItemId, current.delivery_id);
      if (receipts.length) {
        const followUp = await completionFollowUp(current.delivery_id);
        const result = resultEnvelope({ cleanupReceipt: receipts.length === 1 ? receipts[0] : null,
          context: current, nextAction: followUp.next_action, state: "closed", workItemId });
        if (receipts.length > 1) {
          result.cleanup_history = receipts.map(({ session_id, landing_unit_id, finalized_at, outcome }) =>
            ({ session_id, landing_unit_id, finalized_at, outcome }));
        }
        return result;
      }
    }
    return resultEnvelope({
      context: current,
      nextAction: closed
        ? {
            code: "work-complete",
            command: `npm run art -- work status ${workItemId}`,
            reason: "Workspace Delivery ART reports this work item as closed.",
            authority: "workspace-delivery-art",
          }
        : workSessionStartAction(current, workItemId),
      state: closed ? "closed" : "decision-required",
      workItemId,
    });
  }

  async function continueWork(workItemIdInput, postMerge = null, onPublished = null) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      let session = store.readByAlias(workItemId);
      if (!session) {
        if (postMerge) return null;
        return status(workItemId);
      }
      return store.withLock(session.session_id, async () => {
        if (postMerge) {
          session = store.readByAlias(workItemId);
          if (session?.session_id !== postMerge.sessionId || session.updated_at !== postMerge.revision) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_revision_stale",
              "The work session changed before operating verification. Read the current session.",
            );
          }
          const packet = store.readArtifact(session, session.artifacts.review_packet_file);
          if (packet?.status !== "merge-ready" && !(packet?.status === "draft" && packet.custody?.supersedes)) {
            return null;
          }
        }
        if (typeof sourceAdapter.inspectRepositoryAdmission === "function") {
          const admission = await sourceAdapter.inspectRepositoryAdmission(session);
          if (admission.state === "blocked") {
            if (postMerge) return null;
            const blocker = repositoryAdmissionBlocker(admission);
            return resultEnvelope({
              nextAction: publicConfiguredPathAction(blocker.next_action),
              session,
              state: "blocked",
              workItemId,
            });
          }
        }
        if (!postMerge) {
          session = await refreshCompatibleArchitecture(
            session,
            await architectureBinding(session),
          );
        }
        const current = await statusForSession(session, workItemId);
        if (["cleanup-blocked", "cleanup-required", "closed"].includes(current.state)) {
          return postMerge ? null : current;
        }
        if (!postMerge && current.operating_verification) {
          throw new DeliveryArtWorkSessionError("delivery_art_operating_verifier_binding_changed",
            "Review the original merge and the current verifier before running these cases.");
        }
        if (postMerge) {
          if (!isDeliveryArtPostMergeAction(current.facts, current.next_action.code)) return null;
          if ((current.operating_verification?.digest ?? null) !== postMerge.reviewedVerificationDigest) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_operating_verifier_binding_changed",
              "Review the original merge and the current verifier before running these cases.",
              { next_action: current.next_action.code },
            );
          }
          return postMerge.execute(async () => {
            const repoRoot = await sourceAdapter.resolveWorktree(session);
            if (!repoRoot) return statusForSession(session, workItemId);
            const reconciled = await lifecycleController.reconcile(
              buildDeliveryArtLifecycleCompatibilityPlan({
                artifactPath: (relativeFile) => store.artifactPath(session, relativeFile),
                repoRoot,
                session,
              }),
              { afterMergeOnly: true, ...(postMerge.reviewedVerificationDigest ? { reviewedVerificationDigest: postMerge.reviewedVerificationDigest } : {}) },
            );
            if (!reconciled.executed_actions.length) return statusForSession(session, workItemId);
            const updated = {
              ...session,
              state: deliveryArtWorkSessionState(reconciled.projection),
              updated_at: clock().toISOString(),
            };
            store.writeSession(updated);
            return statusForSession(updated, workItemId);
          });
        }
        if ([
          "architecture-human-gate-required",
          "architecture-prerequisite-required",
          "architecture-reconstruction-required",
          "architecture-recovery-required",
          "work-scope-held",
        ].includes(current.next_action.code)) {
          return current;
        }
        const repoRoot = await retirementController.ensureTrackedWorktree(session);
        if (typeof sourceAdapter.prepareAgentSource === "function") {
          await sourceAdapter.prepareAgentSource(session);
        }
        const plan = buildDeliveryArtLifecycleCompatibilityPlan({
          artifactPath: (relativeFile) => store.artifactPath(session, relativeFile),
          repoRoot,
          session,
        });
        let reconciled = await lifecycleController.reconcile(plan);
        const agentSource = typeof sourceAdapter.inspectAgentSource === "function"
          ? await sourceAdapter.inspectAgentSource(session)
          : null;
        const publishableSource =
          reconciled.projection.gate === "source-work" &&
          reconciled.source?.state === "unpushed" &&
          (reconciled.source?.changed_files?.length ?? 0) > 0;
        const missingPullRequest =
          reconciled.projection.gate === "pull-request" &&
          reconciled.pull_request?.state === "missing";
        if (
          (publishableSource || missingPullRequest) &&
          agentSource?.state === "ready" &&
          typeof sourceAdapter.publishAgentSource === "function"
        ) {
          const published = await sourceAdapter.publishAgentSource(session);
          if (published?.state === "published" && published.pull_request?.state === "open" &&
              published.pushed_head === published.pull_request.head_commit) {
            retirementController.recordPublication(session, published);
            onPublished?.(published.pull_request);
          }
          reconciled = await lifecycleController.reconcile(plan);
        }
        const updated = {
          ...session,
          state: deliveryArtWorkSessionState(reconciled.projection),
          updated_at: clock().toISOString(),
        };
        store.writeSession(updated);
        return statusForSession(updated, workItemId);
      });
    });
  }

  async function reconstruct(workItemIdInput, { previousSessionId = null } = {}) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      const session = store.readByAlias(workItemId);
      if (!session) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_not_started",
          "Start the work session before requesting architecture reconstruction.",
        );
      }
      return store.withLock(session.session_id, async () => {
        const interrupted = previousSessionId && store.readReplacement(previousSessionId);
        if (interrupted?.state === "activated" &&
            interrupted.replacement.session_id === session.session_id &&
            interrupted.previous.aliases.includes(workItemId)) {
          return finalizeReplacement(interrupted, workItemId);
        }
        const supersession = await architectureSupersession(session);
        if (!supersession) {
          const current = await continuation(workItemId);
          const architecture = store.readArtifact(
            session,
            session.architecture.artifact_file,
          );
          await contextsFor(session, [current], architecture);
          const proof = await pristineSessionProof(session, architecture);
          if (proof.source.base_commit_available !== false) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_reconstruction_not_required",
              "The work session is already bound to the current architecture packet and its source base is available.",
            );
          }
          if (
            !proof.evidence_pristine ||
            !proof.current_landing_unit_id ||
            !proof.readiness_receipt_absent ||
            !proof.review_packet_absent ||
            proof.source.pristine !== true
          ) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_reconstruction_not_pristine",
              "Only a pristine work session can repair an invalid source base.",
              proof,
            );
          }

          const transition = await replacePristineSession({
            architecture,
            current,
            kind: "source-base",
            proof,
            landingUnitId: session.landing_unit_id,
            session,
            workItemId,
          });
          return finalizeReplacement(transition, workItemId, current);
        }
        if (!supersession.reconstructable) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_reconstruction_not_pristine",
            "Only a pristine work session can be reconstructed against current architecture.",
            supersessionProjection(supersession),
          );
        }

        const current = await continuation(workItemId);
        await contextsFor(
          session,
          [current],
          supersession.current_artifact,
        );
        const landingUnitId = architectureLandingUnitId({
          architecture: supersession.current_artifact,
          coveredWorkItemIds: session.covered_work_item_ids,
        });
        if (!landingUnitId) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_landing_unit_mismatch",
            "The current architecture does not define this work-session scope as one Landing Unit.",
          );
        }
        const transition = await replacePristineSession({
          architecture: supersession.current_artifact,
          current,
          kind: "architecture",
          proof: supersession.pristine_proof,
          landingUnitId,
          session,
          workItemId,
        });
        return finalizeReplacement(transition, workItemId, current);
      });
    });
  }

  async function recover(workItemIdInput, { operatorId, recovery } = {}) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      const session = store.readByAlias(workItemId);
      const prior = store.readRecoveryReceiptBySessionId(recovery.session_id);
      const unmerged = recovery.mode === "archive-unmerged";
      const evidenceBearing = recovery.mode === "archive-merged-evidence";
      const resumeReviewedSource = recovery.mode === "resume-reviewed-source";
      if (recovery.mode && !unmerged && !evidenceBearing && !resumeReviewedSource) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_recovery_mode_invalid",
          "Recovery mode is not supported.",
        );
      }
      if (!session || session.session_id !== recovery.session_id) {
        if (
          prior?.work_item_id === workItemId &&
          prior.operator_id === operatorId &&
          prior.session_revision === recovery.session_revision &&
          prior.reason === recovery.reason &&
          canonicalStringify(prior.pull_request) ===
            canonicalStringify(recovery.pull_request) &&
          (prior.mode ?? null) === (recovery.mode ?? null) &&
          canonicalStringify(prior.source ?? null) === canonicalStringify(recovery.source ?? null)
        ) {
          const archived = store.readRecoveredSessionBySessionId(recovery.session_id);
          if (!archived) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_recovery_archive_missing",
              "The recovery receipt exists but the session archive is incomplete.",
            );
          }
          store.archiveRecoveredSession(archived, prior);
          return resultEnvelope({
            nextAction: {
              code: "art-blocker-review-required",
              reason: "Recovery archived the old session; review its ART blocker before starting a fresh Landing Unit.",
              authority: "workspace-delivery-art",
            },
            recoveryReceipt: prior,
            state: "recovery-recorded",
            workItemId,
          });
        }
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_recovery_session_mismatch",
          "Recovery must bind the exact active or already archived session.",
        );
      }
      return store.withLock(session.session_id, async () => {
        if (recovery.session_revision !== session.updated_at) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_revision_mismatch",
            "Recovery must bind the current session revision.",
          );
        }
        const context = await continuation(workItemId);
        const target = targetItem(context);
        if (
          CLOSED_ART_STATES.has(String(target.status).toLowerCase()) ||
          target.owner_repo !== session.owner_repo ||
          session.operator.id !== operatorId
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_target_invalid",
            "Recovery requires an open ART item with the original owner and operator.",
          );
        }
        const projected = await statusForSession(session, workItemId, context);
        if (resumeReviewedSource) {
          const supersession = await architectureSupersession(session);
          const pr = supersession?.pristine_proof.source?.pull_request;
          const scope = await coveredContexts(session, workItemId, context);
          if (projected.next_action.code !== "architecture-reviewed-source-refresh-required" ||
              !supersession?.reviewed_source_resumable ||
              canonicalStringify({ url: pr.url, head_commit: pr.head_commit, merge_commit: null }) !== canonicalStringify(recovery.pull_request) ||
              scope.some(entry => entry.delivery_id !== session.delivery_id ||
                targetItem(entry)?.owner_repo !== session.owner_repo || CLOSED_ART_STATES.has(String(targetItem(entry)?.status).toLowerCase()))) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_recovery_source_mismatch",
              "The reviewed pull request, source workspace, or covered work changed. Read the current session before continuing.",
            );
          }
          const records = [
            session.architecture.artifact_file, session.artifacts.work_start_file,
            session.artifacts.evidence_file, session.artifacts.review_packet_file, session.artifacts.readiness_receipt_file,
          ].map(file => ({ file, value: store.readArtifact(session, file) }));
          const refreshed = await refreshCompatibleArchitecture(session,
            { mode: "compatible-refresh", artifact: supersession.current_artifact }, async () => {
              const source = await sourceAdapter.inspectPristineSession(session);
              if (!reviewedOpenSourceCanResume(session, supersession.artifact, supersession.current_artifact, source) ||
                  source.pull_request.head_commit !== recovery.pull_request.head_commit ||
                  source.pull_request.url !== recovery.pull_request.url) {
                throw new DeliveryArtWorkSessionError("delivery_art_work_session_recovery_source_mismatch",
                  "The reviewed source changed while preparing the verification plan.");
              }
              const archive = `artifacts/reviewed-source-refresh-${supersession.bound_architecture.digest.slice(7)}.json`;
              if (!store.readArtifact(session, archive)) {
                store.writeArtifact(session, archive, { pull_request: recovery.pull_request, reason: recovery.reason, records });
              }
              store.writeArtifact(session, session.artifacts.evidence_file, evidenceTemplate(session));
            });
          return statusForSession(refreshed, workItemId, context);
        }
        const operatingEvidenceReplacement = evidenceBearing &&
          (
            (
              projected.projection?.state === "operating-evidence-retry-required" &&
              projected.facts?.operating_evidence === "invalid"
            ) ||
            (
              projected.projection?.state === "operating-evidence-acquisition-required" &&
              projected.facts?.operating_evidence === "required"
            )
          ) &&
          projected.facts?.pull_request === "merged" &&
          projected.facts?.review_packet === "merge-ready";
        if (
          !["architecture-recovery-required", "architecture-reviewed-closeout-required"].includes(projected.next_action?.code) &&
          !operatingEvidenceReplacement &&
          (!unmerged || projected.state !== "architecture-superseded") &&
          projected.projection?.state !== "pre-merge-source-binding-invalid"
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_not_required",
            "Only a superseded active session, invalid pre-merge source binding, or merged attempt requiring reviewed operating-evidence replacement can use recovery.",
          );
        }
        const reviewPacket = store.readArtifact(
          session,
          session.artifacts.review_packet_file,
        );
        const readinessReceipt = store.readArtifact(
          session,
          session.artifacts.readiness_receipt_file,
        );
        const incompleteLocalDraft = !evidenceBearing &&
          ["local-draft", "legacy-local-draft"].includes(
            projected.facts?.review_packet,
          );
        if (
          readinessReceipt !== null ||
          (!evidenceBearing && reviewPacket !== null && !incompleteLocalDraft)
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_evidence_exists",
            "A session with durable, finalized, invalid, or readiness evidence cannot be archived by this recovery path.",
          );
        }
        const pullRequest = await sourceAdapter.inspectPullRequest(session);
        let sourceProof = null;
        let preservedReviewPacket = null;
        if (unmerged) {
          const supersession = await architectureSupersession(session);
          const source = supersession?.pristine_proof.source;
          if (
            projected.state !== "architecture-superseded" ||
            !supersession?.pristine_proof.evidence_pristine ||
            !supersession?.pristine_proof.readiness_receipt_absent ||
            !supersession?.pristine_proof.review_packet_absent ||
            !supersession?.pristine_proof.current_landing_unit_id ||
            pullRequest?.state !== "missing" ||
            source?.pull_request?.state !== "missing" ||
            source?.remote_branch_head !== null ||
            source?.worktree_present !== true ||
            source?.changed_files?.length !== 0 ||
            !/^[0-9a-f]{40}$/.test(source?.local_branch_head ?? "") ||
            source.local_branch_head !== source.worktree_head ||
            source.local_branch_head !== recovery.source.local_branch_head ||
            source.worktree_head !== recovery.source.worktree_head
          ) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_recovery_source_mismatch",
              "Unmerged recovery requires clean local source at the exact stated head, no remote branch or PR, and no completion evidence.",
            );
          }
          sourceProof = {
            changed_files: source.changed_files,
            local_branch_head: source.local_branch_head,
            pull_request_state: pullRequest.state,
            remote_branch_head: source.remote_branch_head,
            worktree_head: source.worktree_head,
            worktree_present: source.worktree_present,
          };
        } else if (
          pullRequest?.state !== "merged" ||
          pullRequest.base_ref !== session.landing_unit.base_ref.replace(/^origin\//, "") ||
          !/^[0-9a-f]{40}$/.test(pullRequest.head_commit ?? "") ||
          !/^[0-9a-f]{40}$/.test(pullRequest.merge_commit ?? "") ||
          canonicalStringify({
            url: pullRequest.url,
            head_commit: pullRequest.head_commit,
            merge_commit: pullRequest.merge_commit,
          }) !== canonicalStringify(recovery.pull_request)
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_pr_mismatch",
            "The live merged PR does not match the operator's exact recovery decision.",
          );
        }
        if (evidenceBearing) {
          preservedReviewPacket = preservedMergeReadyReviewPacketProof({
            packet: reviewPacket,
            pullRequest,
            session,
          });
          if (!preservedReviewPacket) {
            throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_recovery_review_packet_invalid",
              "Evidence-bearing recovery requires one durable non-finalized merge-ready Review Packet bound to the exact session and merged PR head.",
            );
          }
        }
        const receiptBody = {
          schema_version: 1,
          artifact_type: "delivery_art_work_session_recovery_receipt",
          receipt_id: `work-session-recovery:${session.session_id}`,
          delivery_id: session.delivery_id,
          work_item_id: workItemId,
          session_id: session.session_id,
          session_revision: session.updated_at,
          session_digest: canonicalDigest(session),
          landing_unit_id: session.landing_unit_id,
          caller_id: session.caller_id,
          operator_id: operatorId,
          reason: recovery.reason,
          pull_request: recovery.pull_request ?? null,
          ...(unmerged ? {
            mode: recovery.mode,
            source: recovery.source,
            source_proof: sourceProof,
          } : {}),
          ...(evidenceBearing ? {
            mode: recovery.mode,
            preserved_review_packet: preservedReviewPacket,
          } : {}),
          missing_premerge_review_packet: !evidenceBearing,
          missing_readiness_receipt: true,
          recorded_at: clock().toISOString(),
          integrity: { content_digest: null },
        };
        const proposedReceipt = {
          ...receiptBody,
          integrity: { content_digest: canonicalDigest(receiptBody) },
        };
        if (prior && (
          prior.work_item_id !== workItemId ||
          prior.operator_id !== operatorId ||
          prior.session_revision !== recovery.session_revision ||
          prior.session_digest !== canonicalDigest(session) ||
          prior.reason !== recovery.reason ||
          canonicalStringify(prior.pull_request) !== canonicalStringify(recovery.pull_request) ||
          (prior.mode ?? null) !== (recovery.mode ?? null) ||
          canonicalStringify(prior.source ?? null) !== canonicalStringify(recovery.source ?? null)
        )) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_receipt_conflict",
            "An existing recovery receipt is bound to a different decision.",
          );
        }
        const receipt = prior ?? proposedReceipt;
        store.archiveRecoveredSession(session, receipt);
        return resultEnvelope({
          nextAction: {
            code: "art-blocker-review-required",
            reason: "The old session is archived, not completed. Review the ART blocker before a fresh session starts.",
            authority: "workspace-delivery-art",
          },
          recoveryReceipt: receipt,
          state: "recovery-recorded",
          workItemId,
        });
      });
    });
  }

  async function merge(workItemIdInput) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      const session = store.readByAlias(workItemId);
      if (!session) {
        throw new DeliveryArtWorkSessionError(
          "delivery_art_work_session_not_started",
          "Start the work session before requesting source merge.",
        );
      }
      return store.withLock(session.session_id, async () => {
        const current = await statusForSession(session, workItemId);
        if (current.next_action.code !== "source-merge-approval-required") {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_merge_not_ready",
            "Source merge requires the exact open pull request, exact-head human approval, and a durable merge-ready Review Packet.",
            {
              current_state: current.state,
              next_action: current.next_action.code,
              required_gate: "source-merge",
            },
          );
        }
        const merged = await sourceAdapter.mergePullRequest(
          session,
          current.pull_request,
        );
        if (
          merged.state !== "merged" ||
          merged.url !== current.pull_request.url ||
          merged.head_commit !== current.pull_request.head_commit ||
          !merged.merge_commit
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_merge_outcome_unknown",
            "Source merge did not produce exact merged pull-request evidence.",
            { merged },
          );
        }
        const updated = {
          ...session,
          state: "implementation-ready",
          updated_at: clock().toISOString(),
        };
        store.writeSession(updated);
        return statusForSession(updated, workItemId);
      });
    });
  }

  async function close(workItemIdInput) {
    const workItemId = normalizeWorkItemId(workItemIdInput);
    return store.withLock(workItemId, async () => {
      const session = store.readByAlias(workItemId);
      if (!session) {
        const receipt = retirementController.readReceiptByAlias(workItemId);
        if (receipt) {
          const followUp = await completionFollowUp(receipt.delivery_id);
          return resultEnvelope({
            cleanupReceipt: receipt,
            nextAction: followUp.next_action,
            state: "closed",
            workItemId,
          });
        }
        return status(workItemId);
      }
      return store.withLock(session.session_id, async () => {
        const receipt = retirementController.readReceiptBySessionId(
          session.session_id,
        );
        if (receipt) {
          const followUp = await completionFollowUp(receipt.delivery_id);
          return terminalCleanupResult(
            await retirementController.retire({ pullRequest: null, session }),
            workItemId,
            followUp.next_action,
          );
        }
        const authoritative = await continuation(workItemId);
        const authoritativeContexts = await coveredContexts(
          session,
          workItemId,
          authoritative,
        );
        const artAlreadyClosed = coveredScopeClosed(authoritativeContexts);
        const current = await statusForSession(session, workItemId, authoritative);
        if (artAlreadyClosed && !(resourceRetirementActive())) {
          store.removeSession(session);
          return current;
        }
        const reviewedCloseout = current.next_action.code === "architecture-reviewed-closeout-required" ||
          artAlreadyClosed && !store.readArtifact(session, session.artifacts.review_packet_file);
        if (reviewedCloseout && typeof artifactAdapter.findFinalizedReviewPacket === "function") {
          const pullRequest = await sourceAdapter.inspectPullRequest(session);
          const scopeMatches = authoritativeContexts.every(entry =>
            entry.delivery_id === session.delivery_id && targetItem(entry)?.owner_repo === session.owner_repo);
          const architecture = session.architecture.required ? await architectureBinding(session) : null;
          const sameLanding = !architecture || architectureLandingUnitId({
            architecture: architecture.current_artifact ?? architecture.artifact,
            coveredWorkItemIds: session.covered_work_item_ids,
          }) === session.landing_unit_id;
          if (scopeMatches && sameLanding && pullRequest?.state === "merged") {
            const { packet } = await artifactAdapter.findFinalizedReviewPacket({
              deliveryId: session.delivery_id,
              matches: candidate => finalizedReviewMatchesLandedSession(candidate, session, pullRequest),
            });
            if (packet) store.writeArtifact(session, session.artifacts.review_packet_file, packet);
            else if (!artAlreadyClosed) throw new DeliveryArtWorkSessionError(
              "delivery_art_work_session_finalized_review_missing",
              "The original merge is visible but a finalized review for this exact scope could not be confirmed.",
            );
          } else if (!artAlreadyClosed) throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_recovery_target_invalid",
            "The current work scope or original merged pull request no longer matches this session.",
          );
        }
        if (
          !artAlreadyClosed &&
          !reviewedCloseout && current.next_action.code !== "art-closeout-required"
        ) {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_closeout_not_ready",
            "Work closeout requires one finalized Review Packet and explicit ART closeout readiness.",
            {
              current_state: current.state,
              required_gate: "art-closeout",
            },
          );
        }
        if (!artAlreadyClosed && typeof closeAdapter?.close !== "function") {
          throw new DeliveryArtWorkSessionError(
            "delivery_art_work_session_close_adapter_missing",
            "Delivery ART closeout adapter is unavailable.",
          );
        }
        let closeout = null;
        let closeoutNextAction = null;
        if (!artAlreadyClosed) {
          const closed = await closeAdapter.close({
            packetPath: store.artifactPath(
              session,
              session.artifacts.review_packet_file,
            ),
            session,
            workItemId,
          });
          if (!closed?.complete) {
            return resultEnvelope({
              closeout: closed.closeout,
              context: current,
              nextAction: closed.next_action,
              session,
              state: "closeout-required",
              workItemId,
            });
          }
          closeout = closed.closeout;
          closeoutNextAction = closed.next_action;
        }
        if (!(resourceRetirementActive())) {
          store.removeSession(session);
          const followUp = closeoutNextAction
            ? null
            : await completionFollowUp(session.delivery_id);
          return resultEnvelope({
            closeout,
            nextAction: closeoutNextAction ?? followUp.next_action,
            session: { ...session, state: "closed" },
            state: "closed",
            workItemId,
          });
        }
        const retirement = await retirementController.retire({
          pullRequest: await sourceAdapter.inspectPullRequest(session),
          session,
        });
        const followUp = await completionFollowUp(session.delivery_id);
        const result = terminalCleanupResult(
          retirement,
          workItemId,
          closeoutNextAction ?? followUp.next_action,
        );
        return closeout ? { ...result, closeout } : result;
      });
    });
  }

  return {
    sourceAccessWorkItemId,
    close,
    continue: (workItemId, onPublished) => continueWork(workItemId, null, onPublished),
    continueAfterMerge: (workItemId, session, execute, reviewedVerificationDigest = null) => continueWork(workItemId, {
      sessionId: session.session_id,
      revision: session.updated_at,
      execute,
      reviewedVerificationDigest,
    }),
    merge,
    preflight,
    prepareSourceCredential,
    verifySourceCredential,
    reconstruct,
    recover,
    start,
    status,
  };
}
