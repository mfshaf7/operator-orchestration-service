import { createHash } from "node:crypto";
import { HttpError, OpenProjectError } from "./errors.js";
import {
  parseDeliveryId,
  parseWorkItemId,
  toDeliveryId,
  toWorkItemId,
} from "./delivery-model.js";
import {
  DELIVERY_BACKLOG_ITERATION_LABEL,
  DELIVERY_TARGET_PI_REQUIRED_TYPES,
} from "./delivery-taxonomy.js";
import { parseIdeaId } from "./idea-model.js";
import { readCompletedChildReviewLinks } from "./delivery-art/review-packet-completion.js";
import { executionPIActiveRoots, projectExecutionPIBoard, projectExecutionPISource } from "./delivery-execution-pi-source.js";

function toExecutionSummaryProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    execution_summary: result.executionSummary,
    workflow_id: "delivery-execution-summary",
  };
}

function toDeliveryInitiativesProjection(result) {
  return {
    initiatives: result.initiatives,
    project: result.project,
    summary: result.summary,
    workflow_id: "delivery-initiatives",
  };
}

function toDeliveryPlanningProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    planning_summary: result.planningSummary,
    workflow_id: "delivery-planning-summary",
  };
}

function toDeliveryPiObjectivesProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    pi_objectives: result.piObjectives,
    workflow_id: "delivery-pi-objectives",
  };
}

function toDeliveryCloseoutReadinessProjection(result) {
  return {
    closeout_readiness: result.closeoutReadiness,
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    workflow_id: "delivery-closeout-readiness",
  };
}

function toDeliveryInitiativeReviewPackProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    review_pack: result.reviewPack,
    workflow_id: "delivery-initiative-review-pack",
  };
}

function toDeliveryInitiativeActiveSessionPacketProjection(result) {
  return {
    active_session_packet: result.activeSessionPacket,
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    workflow_id: "delivery-initiative-active-session-packet",
  };
}

function toDeliveryInitiativeEvidencePacketProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    evidence_packet: result.evidencePacket,
    workflow_id: "delivery-initiative-evidence-packet",
  };
}

function toDeliverySystemDemoProjection(result, deliveryRecordId) {
  return {
    delivery_id: toDeliveryId(deliveryRecordId),
    delivery_record_ref: result.epic.recordRef,
    delivery_record_system: "openproject",
    epic: result.epic,
    field_length: result.fieldLength,
    recorded_entry: result.recordedEntry,
    workflow_id: "delivery-system-demo",
  };
}

function toDeliveryInspectAndAdaptProjection(result, deliveryRecordId) {
  return {
    delivery_id: toDeliveryId(deliveryRecordId),
    delivery_record_ref: result.epic.recordRef,
    delivery_record_system: "openproject",
    epic: result.epic,
    field_length: result.fieldLength,
    recorded_entry: result.recordedEntry,
    workflow_id: "delivery-inspect-and-adapt",
  };
}

function toDeliveryPiReviewProjection(result, deliveryRecordId) {
  return {
    delivery_id: toDeliveryId(deliveryRecordId),
    delivery_record_ref: result.epic.recordRef,
    delivery_record_system: "openproject",
    epic: result.epic,
    summary: result.summary,
    updated: result.updated,
    workflow_id: "delivery-pi-review",
  };
}

function toDeliveryInitiativeCloseProjection(
  result,
  deliveryRecordId,
  sourceCloseoutReceipt,
) {
  return {
    action_applied: result.actionApplied,
    completion_evidence_state: result.completionEvidenceState,
    delivery_id: toDeliveryId(deliveryRecordId),
    delivery_initiative: result.deliveryInitiative,
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    inspect_and_adapt_entry: result.inspectAndAdaptEntry,
    source_closeout_receipt: sourceCloseoutReceipt,
    source_closeout_status: sourceCloseoutReceipt.status,
    steps_applied: result.stepsApplied,
    system_demo_entry: result.systemDemoEntry,
    workflow_id: "delivery-initiative-close",
  };
}

function toWorkItemCompleteProjection(result) {
  return {
    attachments_added: result.attachmentsAdded,
    attachments_replaced: result.attachmentsReplaced,
    changes_applied: result.changes,
    completion_evidence_state: result.completionEvidenceState,
    note_applied: result.noteApplied,
    work_item: result.workPackage,
    work_item_id: toWorkItemId(result.workPackage.id),
    work_item_record_ref: result.workPackage.recordRef,
    work_item_record_system: "openproject",
    workflow_id: "delivery-work-item-complete",
  };
}

function toWorkItemStaleOpenCloseProjection(result) {
  return {
    action_applied: result.actionApplied,
    attachments_added: result.attachmentsAdded,
    attachments_replaced: result.attachmentsReplaced,
    changes_applied: result.changes,
    completion_evidence_state: result.completionEvidenceState,
    note_applied: result.noteApplied,
    stale_open_closeout: result.staleOpenCloseout,
    work_item: result.workPackage,
    work_item_id: toWorkItemId(result.workPackage.id),
    work_item_record_ref: result.workPackage.recordRef,
    work_item_record_system: "openproject",
    workflow_id: "delivery-work-item-stale-open-close",
  };
}

function toWorkItemContinuationContextProjection(result) {
  return {
    continuation_context: result.continuationContext,
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    workflow_id: "delivery-work-item-continuation-context",
  };
}

function toWorkItemEvidencePacketProjection(result) {
  return {
    continuation_context: result.continuationContext,
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    evidence_packet: result.evidencePacket,
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    workflow_id: "delivery-work-item-evidence-packet",
  };
}

function assertExecutableContinuationTarget(result) {
  const targetItem = result?.continuationContext?.target_item;
  if (!targetItem) {
    return;
  }

  if (targetItem.type === "Epic" && targetItem.parent_id === null) {
    throw new OpenProjectError(
      "validation_failure",
      "Top-level delivery Epic shells are not executable work items. Use delivery initiative planning, governance, or review-pack surfaces before choosing a child work item.",
      422,
      "initiative_epic_not_executable",
    );
  }
}

function normalizeWgcfArtReadinessMode(value) {
  return value === "required" ? "required" : "off";
}

function wgcfReadinessAllowed(readiness) {
  return (
    readiness &&
    typeof readiness === "object" &&
    !Array.isArray(readiness) &&
    readiness.mutation_allowed === true
  );
}

function isWgcfArtReadinessError(error) {
  if (error instanceof HttpError) {
    return String(error.code ?? "").startsWith("wgcf_art_readiness");
  }
  return (
    error instanceof OpenProjectError &&
    error.errorClass === "validation_failure" &&
    error.details?.workflow_id === "delivery-art-wgcf-readiness-required"
  );
}

function toWorkItemUpdateProjection(result) {
  return {
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    work_item: result.workItem,
    changes_applied: result.changesApplied,
    workflow_id: "delivery-work-item-update",
  };
}

function toWorkItemCreateProjection(result) {
  return {
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    parent_work_item_id: toWorkItemId(result.parentWorkItemRecordId),
    work_item: result.workItem,
    creation_applied: result.creationApplied,
    workflow_id: "delivery-work-item-create",
  };
}

function toWorkItemMoveProjection(result) {
  return {
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    parent_work_item_id:
      result.workItem?.parentId ? toWorkItemId(result.workItem.parentId) : null,
    previous_parent_work_item_id: result.previousParentWorkItemRecordId
      ? toWorkItemId(result.previousParentWorkItemRecordId)
      : null,
    work_item: result.workItem,
    changes_applied: result.changesApplied,
    note_applied: result.noteApplied ?? null,
    workflow_id: "delivery-work-item-move",
  };
}

function toWorkItemBlockerProjection(result) {
  return {
    action_applied: result.actionApplied,
    blocker: result.blocker,
    changes_applied: result.changesApplied,
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    work_item: result.workItem,
    workflow_id: "delivery-work-item-blocker",
  };
}

function toWorkItemParkingProjection(result) {
  return {
    action_applied: result.actionApplied,
    changes_applied: result.changesApplied,
    note_applied: result.noteApplied ?? null,
    parking: result.parking,
    work_item_id: toWorkItemId(result.workItemRecordId),
    work_item_record_ref: result.workItemRecordRef,
    work_item_record_system: "openproject",
    work_item: result.workItem,
    workflow_id: "delivery-work-item-parking",
  };
}

function toWorkItemDependencyProjection(result) {
  return {
    action_applied: result.actionApplied,
    created: result.created ?? false,
    depends_on_work_item_id: result.dependsOnWorkItemRecordId
      ? toWorkItemId(result.dependsOnWorkItemRecordId)
      : null,
    relation: result.relation,
    removed_count: result.removedCount ?? 0,
    removed_duplicate_relation_ids: result.removedDuplicateRelationIds ?? [],
    removed_relation_ids: result.removedRelationIds ?? [],
    target_work_item_id: result.targetWorkItemRecordId
      ? toWorkItemId(result.targetWorkItemRecordId)
      : null,
    updated: result.updated ?? false,
    workflow_id: "delivery-work-item-dependency",
  };
}

function toDeliveryInitiativeProjection(result) {
  return {
    changes_applied: result.changesApplied,
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_initiative: result.deliveryInitiative,
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    workflow_id: "delivery-initiative-governance",
  };
}

function toDeliveryPlanProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    plan_result: result.planResult,
    workflow_id: "delivery-plan-apply",
  };
}

function toDeliveryPlanningRepairProjection(result) {
  return {
    delivery_id: toDeliveryId(result.deliveryRecordId),
    delivery_record_ref: result.deliveryRecordRef,
    delivery_record_system: "openproject",
    repair_result: result.repairResult,
    workflow_id: "delivery-plan-repair",
  };
}

function compactPlanningPosture(node) {
  return {
    assignee_login: node?.assignee_login ?? null,
    delivery_team: node?.delivery_team ?? null,
    iteration: node?.iteration ?? null,
    owner_repo: node?.owner_repo ?? null,
    risk_disposition: node?.risk_disposition ?? null,
    risk_owner: node?.risk_owner ?? null,
    risk_review_date: node?.risk_review_date ?? null,
    roam_state: node?.roam_state ?? null,
    responsible_login: node?.responsible_login ?? null,
    status: node?.status ?? null,
    target_pi: node?.target_pi ?? null,
    type: node?.type ?? null,
  };
}

function renderPlanningRepairWorkNote({
  action,
  reason,
  workNote,
}) {
  const renderedAction =
    action === "retarget"
      ? "PI retarget"
      : action === "decommit"
        ? "decommit to backlog"
        : "execution posture correction";
  return [`[Planning repair: ${renderedAction}] ${reason}`, workNote]
    .filter((value) => typeof value === "string" && value.trim())
    .join("\n");
}

function countPlanningRepairActions(repairs) {
  const counts = {
    decommit: 0,
    execution_posture_correction: 0,
    retarget: 0,
  };

  for (const repair of repairs) {
    if (counts[repair.action] !== undefined) {
      counts[repair.action] += 1;
    }
  }

  return counts;
}

function compactBootstrapNode(node) {
  return {
    architecture_anchor_ref: node.architecture_anchor_ref ?? null,
    assignee_login: node.assignee_login ?? null,
    blocked: node.blocked ?? false,
    dependency_blocked: node.dependency_blocked ?? false,
    delivery_team: node.delivery_team ?? null,
    id: node.id,
    initiative_family: node.initiative_family ?? null,
    iteration: node.iteration ?? null,
    lineage_role: node.lineage_role ?? null,
    owner_repo: node.owner_repo ?? null,
    percent_complete: node.percent_complete ?? null,
    pm2_phase: node.pm2_phase ?? null,
    record_ref: node.record_ref,
    required_upstream_ref: node.required_upstream_ref ?? null,
    responsible_login: node.responsible_login ?? null,
    status: node.status,
    subject: node.subject,
    target_pi: node.target_pi ?? null,
    type: node.type,
    updated_at: node.updated_at ?? null,
  };
}

function toDeliverySessionBootstrapProjection(result) {
  return {
    active_fronts: result.activeFronts,
    assignables: result.assignables,
    caller: result.caller,
    review_backlog: result.reviewBacklog,
    runtime: result.runtime,
    workflow_id: "delivery-session-bootstrap",
  };
}

function toDeliverySessionWorkflowHealthProjection(result) {
  return {
    portfolio_summary: result.portfolioSummary,
    project: result.project,
    workflow_health: result.workflowHealth,
    workflow_id: "delivery-session-workflow-health",
  };
}

function toDeliveryProjectQualityPackProjection(result) {
  return {
    project: result.project,
    quality_pack: result.qualityPack,
    workflow_id: "delivery-project-quality-pack",
  };
}

export function createDeliveryService({
  openProjectClient,
  executionPIReader = null,
  workSessionStore = null,
  resolveDeliveryArtArtifact = null,
  audit,
  runtimeContext = {},
  wgcfArtReadinessClient = null,
  wgcfArtReadinessMode = "off",
}) {
  const normalizedWgcfArtReadinessMode = normalizeWgcfArtReadinessMode(
    wgcfArtReadinessMode,
  );
  let planningIndex = null;
  const pendingStatusReads = new Map();

  function readPackageStatusSummary(scope, callerId) {
    const key = JSON.stringify([callerId, scope]);
    const existing = pendingStatusReads.get(key);
    if (existing) return existing;
    const retained = scope === "retained";
    const result = (async () => {
      const roots = await openProjectClient.listPrototypeDeliveryApplicationTargets({
        statusOnly: true, ...(retained ? { retainedOnly: true } : { operatingOnly: true }),
      });
      const counts = retained ? { done: 0, retired: 0 } : { new: 0, ready: 0, "in-progress": 0, blocked: 0, parked: 0 };
      if (!Array.isArray(roots) || roots.length > 8192) {
        throw new HttpError(502, "delivery_summary_scope_invalid", "The Delivery package summary could not be verified.");
      }
      const ids = new Set();
      for (const root of roots) {
        if (!Number.isSafeInteger(root.recordId) || root.recordId < 1 || ids.has(root.recordId) ||
            root.recordRef !== `openproject://work_packages/${root.recordId}` || !Object.hasOwn(counts, root.status)) {
          throw new HttpError(502, "delivery_summary_scope_invalid", "The owner returned a package outside the requested summary.");
        }
        ids.add(root.recordId);
        counts[root.status]++;
      }
      return { schema_version: 1, workflow_id: `delivery-${scope}-summary`, counts, mutation_authority: "none" };
    })();
    pendingStatusReads.set(key, result);
    void result.finally(() => { pendingStatusReads.delete(key); }).catch(() => undefined);
    return result;
  }

  async function currentPlanningIndex(roots, refresh) {
    const key = JSON.stringify(roots.map(root => [root.id, root.record_version]).sort((a, b) => a[0] - b[0]));
    if (!refresh && planningIndex?.key === key && planningIndex.expires > Date.now()) return planningIndex.result;
    const state = { key, expires: Infinity, result: null };
    planningIndex = state;
    state.result = Promise.resolve().then(async () => {
      const index = await openProjectClient.readDeliveryPlanningIndex({ recordIds: roots.map(root => root.id) });
      state.expires = Date.now() + 30_000;
      return { ...index, indexed_at: new Date().toISOString() };
    }).catch(error => {
      if (planningIndex === state) planningIndex = null;
      throw error;
    });
    return state.result;
  }

  async function closeSourceProposalAfterDelivery({
    callerId,
    closeoutNotes,
    correlationId,
    result,
  }) {
    const deliveryRecordRef = result.deliveryRecordRef;
    const originIdeaRef = result.deliveryInitiative?.originIdeaRef ?? null;
    if (!originIdeaRef) {
      const receipt = {
        delivery_record_ref: deliveryRecordRef,
        error: null,
        idea_id: null,
        source_record_ref: null,
        status: "not_applicable",
        workflow_id: "accepted-idea-delivery-closeout",
      };
      audit.emit({
        backend: {
          result: "not_applicable",
          system: "openproject",
          target_ref: deliveryRecordRef,
        },
        caller: { id: callerId },
        correlation_id: correlationId,
        event_type: "delivery.source_closeout.recorded",
        outcome: "success",
        status: receipt.status,
      });
      return receipt;
    }

    const sourceRecordId = parseIdeaId(originIdeaRef);
    if (!sourceRecordId) {
      const receipt = {
        delivery_record_ref: deliveryRecordRef,
        error: {
          code: "source_idea_ref_invalid",
          class: "backend_contract_drift",
          message: `Delivery initiative points to invalid source idea ref ${originIdeaRef}.`,
        },
        idea_id: originIdeaRef,
        source_record_ref: null,
        status: "source_closeout_pending",
        workflow_id: "accepted-idea-delivery-closeout",
      };
      audit.emit({
        backend: {
          result: "failed",
          system: "openproject",
          target_ref: deliveryRecordRef,
        },
        caller: { id: callerId },
        correlation_id: correlationId,
        error_class: receipt.error.class,
        event_type: "delivery.source_closeout.recorded",
        outcome: "failure",
        status: receipt.status,
      });
      return receipt;
    }

    let currentRecord = null;
    try {
      currentRecord = await openProjectClient.getIdea(sourceRecordId);
      const currentStatus = currentRecord.status?.trim().toLowerCase() ?? "";
      if (!new Set(["accepted", "implemented"]).has(currentStatus)) {
        throw new OpenProjectError(
          "validation_failure",
          `Idea ${originIdeaRef} is currently ${currentRecord.status} and cannot be closed out from that state.`,
          409,
          "closeout_status_invalid",
        );
      }
      if (!currentRecord.deliveryRef) {
        throw new OpenProjectError(
          "backend_contract_drift",
          `Idea ${originIdeaRef} does not carry its delivery backlink.`,
          409,
          "closeout_delivery_ref_missing",
        );
      }
      if (currentRecord.deliveryRef !== deliveryRecordRef) {
        throw new OpenProjectError(
          "backend_contract_drift",
          `Idea ${originIdeaRef} points to ${currentRecord.deliveryRef}, not completed Delivery record ${deliveryRecordRef}.`,
          409,
          "delivery_backlink_mismatch",
        );
      }

      const closeoutResult = await openProjectClient.closeAcceptedIdeaDelivery({
        closeoutNotes,
        currentRecord,
        recordId: sourceRecordId,
      });
      const receipt = {
        delivery_record_ref: closeoutResult.deliveryRecord.recordRef,
        error: null,
        idea_id: closeoutResult.sourceRecord.ideaId,
        source_record_ref: closeoutResult.sourceRecord.recordRef,
        status: closeoutResult.replayed ? "replayed" : "implemented",
        workflow_id: "accepted-idea-delivery-closeout",
      };
      audit.emit({
        backend: {
          related_target_ref: receipt.source_record_ref,
          result: closeoutResult.replayed ? "replayed" : "updated",
          system: "openproject",
          target_ref: deliveryRecordRef,
        },
        caller: { id: callerId },
        correlation_id: correlationId,
        event_type: "delivery.source_closeout.recorded",
        outcome: "success",
        status: receipt.status,
      });
      return receipt;
    } catch (error) {
      const receipt = {
        delivery_record_ref: deliveryRecordRef,
        error: {
          code:
            error instanceof HttpError
              ? error.code
              : error instanceof OpenProjectError
                ? typeof error.details === "string"
                  ? error.details
                  : error.errorClass
                : "unexpected_error",
          class:
            error instanceof OpenProjectError
              ? error.errorClass
              : error instanceof HttpError
                ? "workflow_error"
                : "unexpected_error",
          message: error instanceof Error ? error.message : "Source closeout failed.",
        },
        idea_id: currentRecord?.ideaId ?? originIdeaRef,
        retry: {
          method: "POST",
          path: `/v1/ideas/${originIdeaRef}/closeout`,
        },
        source_record_ref: currentRecord?.recordRef ?? null,
        status: "source_closeout_pending",
        workflow_id: "accepted-idea-delivery-closeout",
      };
      audit.emit({
        backend: {
          related_target_ref: receipt.source_record_ref,
          result: "failed",
          system: "openproject",
          target_ref: deliveryRecordRef,
        },
        caller: { id: callerId },
        correlation_id: correlationId,
        error_class: receipt.error.class,
        event_type: "delivery.source_closeout.recorded",
        outcome: "failure",
        status: receipt.status,
      });
      return receipt;
    }
  }

  async function enforceWgcfArtReadiness({
    callerId,
    correlationId,
    operation,
    recordId,
  }) {
    if (normalizedWgcfArtReadinessMode !== "required") {
      return null;
    }

    if (!wgcfArtReadinessClient) {
      throw new HttpError(
        503,
        "wgcf_art_readiness_not_configured",
        "WGCF ART readiness is required but no readiness client is configured.",
      );
    }

    try {
      const contextResult = await openProjectClient.getDeliveryWorkItemContinuationContext({
        recordId,
      });
      assertExecutableContinuationTarget(contextResult);
      const brokerContext = toWorkItemContinuationContextProjection(contextResult);
      const readiness = await wgcfArtReadinessClient.evaluate({
        context: brokerContext,
        operation,
        targetItemId: recordId,
      });
      const allowed = wgcfReadinessAllowed(readiness);

      audit.emit({
        backend: {
          result: allowed ? "checked" : "blocked",
          system: "workspace-governance-control-fabric",
          target_ref: `openproject://work_packages/${recordId}`,
        },
        caller: {
          id: callerId,
        },
        correlation_id: correlationId,
        event_type: "delivery.work_item.wgcf_readiness.checked",
        operation,
        outcome: allowed ? "success" : "blocked",
        receipt_id: readiness?.receipt_id ?? null,
        status: readiness?.outcome ?? "unknown",
      });

      if (!allowed) {
        throw new OpenProjectError(
          "validation_failure",
          "WGCF ART readiness blocked this mutation.",
          422,
          {
            workflow_id: "delivery-art-wgcf-readiness-required",
            wgcf_art_readiness: readiness,
          },
        );
      }

      return readiness;
    } catch (error) {
      if (
        error instanceof OpenProjectError &&
        error.errorClass === "validation_failure" &&
        error.details?.workflow_id === "delivery-art-wgcf-readiness-required"
      ) {
        throw error;
      }

      audit.emit({
        backend: {
          result: "failed",
          system: "workspace-governance-control-fabric",
          target_ref: `openproject://work_packages/${recordId}`,
        },
        caller: {
          id: callerId,
        },
        correlation_id: correlationId,
        error_class:
          error instanceof HttpError
            ? error.code
            : error instanceof OpenProjectError
              ? error.errorClass
              : "unexpected_error",
        event_type: "delivery.work_item.wgcf_readiness.checked",
        operation,
        outcome: "failure",
        status: "readiness_failed",
      });

      throw error;
    }
  }

  return {
    async readDeliveryHistoryTarget({ deliveryId }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) throw new HttpError(400,"delivery_history_id_invalid","An exact Delivery initiative is required.");
      const target = await openProjectClient.getDeliveryHistoryTarget({recordId});
      if (!target || target.recordRef !== `openproject://work_packages/${recordId}`) throw new HttpError(404,"delivery_not_found","The exact target is not in Workspace Delivery ART.");
      return target;
    },
    async getDeliveryActivityPage({ deliveryId, page = 1, limit = 25 }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId || !Number.isSafeInteger(page) || page < 1 || page > 100000 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new HttpError(400, "delivery_activity_page_invalid", "Activity requires one Delivery initiative, page1 or later and limit1-50.");
      }
      const target = await openProjectClient.getDeliveryHistoryTarget({ recordId });
      if (!target || target.recordRef !== `openproject://work_packages/${recordId}`) {
        throw new HttpError(404, "delivery_not_found", "The exact target is not in Workspace Delivery ART.");
      }
      return openProjectClient.listDeliveryItemActivities({ recordId, offset: page, pageSize: limit });
    },
    async getDeliverySessionBootstrap({
      callerId,
      callerAuthMode,
      correlationId,
    }) {
      try {
        const [initiativeResult, assignableResult] = await Promise.all([
          openProjectClient.listDeliveryInitiatives({
            includeDone: false,
            includeInactive: true,
          }),
          openProjectClient.listDeliveryProjectAssignablePrincipals(),
        ]);

        const activeFronts = initiativeResult.initiatives
          .map((initiative) => {
            const activeItems = initiative.open_descendants
              .filter((node) => node.status.toLowerCase() === "in-progress")
              .map((node) => compactBootstrapNode(node));
            const nextReadyItems = initiative.open_descendants
              .filter((node) => node.status.toLowerCase() === "ready")
              .map((node) => compactBootstrapNode(node));

            if (activeItems.length === 0 && nextReadyItems.length === 0) {
              return null;
            }

            return {
              closing_ready: initiative.closing_ready,
              closeout_ready: initiative.closeout_ready,
              delivery_id: toDeliveryId(initiative.epic.id),
              delivery_record_ref: initiative.epic.record_ref,
              epic: compactBootstrapNode(initiative.epic),
              initiative_review: initiative.initiative_review,
              next_ready_items: nextReadyItems,
              open_active_items: activeItems,
              summary: {
                active_item_count: activeItems.length,
                blocked_count: initiative.summary.blocked_count,
                next_ready_count: nextReadyItems.length,
                open_descendant_count: initiative.summary.open_descendant_count,
              },
            };
          })
          .filter(Boolean);

        const compactReviewEntry = (initiative) => ({
          closing_reasons: initiative.closing_reasons,
          closeout_reasons: initiative.closeout_reasons,
          delivery_id: toDeliveryId(initiative.epic.id),
          delivery_record_ref: initiative.epic.record_ref,
          epic: compactBootstrapNode(initiative.epic),
          initiative_review: initiative.initiative_review,
          retirement_reasons: initiative.retirement_reasons,
          summary: {
            blocked_count: initiative.summary.blocked_count,
            completed_with_weak_evidence_count:
              initiative.summary.completed_with_weak_evidence_count,
            completed_with_weak_done_narrative_count:
              initiative.summary.completed_with_weak_done_narrative_count,
            completed_without_evidence_count:
              initiative.summary.completed_without_evidence_count,
            completed_without_owner_count:
              initiative.summary.completed_without_owner_count,
            open_descendant_count: initiative.summary.open_descendant_count,
            retired_count: initiative.summary.retired_count,
            unresolved_dependency_count:
              initiative.summary.unresolved_dependency_count,
          },
        });

        const readyForClosing = initiativeResult.initiatives
          .filter((initiative) => initiative.closing_ready)
          .map((initiative) => compactReviewEntry(initiative));
        const readyForCloseout = initiativeResult.initiatives
          .filter((initiative) => initiative.closeout_ready)
          .map((initiative) => compactReviewEntry(initiative));
        const readyForRetirement = initiativeResult.initiatives
          .filter((initiative) => initiative.retirement_ready)
          .map((initiative) => compactReviewEntry(initiative));
        const blockedInitiatives = initiativeResult.initiatives
          .filter((initiative) => initiative.summary.blocked_count > 0)
          .map((initiative) => compactReviewEntry(initiative));

        const activeItemCount = activeFronts.reduce(
          (total, initiative) => total + initiative.summary.active_item_count,
          0,
        );
        const nextReadyCount = activeFronts.reduce(
          (total, initiative) => total + initiative.summary.next_ready_count,
          0,
        );

        const projection = {
          activeFronts: {
            initiatives: activeFronts,
            summary: {
              active_initiative_count: activeFronts.length,
              active_item_count: activeItemCount,
              next_ready_count: nextReadyCount,
            },
          },
          assignables: {
            principals: assignableResult.principals,
            project: assignableResult.project,
            summary: {
              assignable_count: assignableResult.principals.length,
            },
          },
          caller: {
            auth_mode: callerAuthMode ?? null,
            id: callerId,
          },
          reviewBacklog: {
            blocked_initiatives: blockedInitiatives,
            ready_for_closing: readyForClosing,
            ready_for_closeout: readyForCloseout,
            ready_for_retirement: readyForRetirement,
            summary: {
              blocked_count: blockedInitiatives.length,
              ready_for_closing_count: readyForClosing.length,
              ready_for_closeout_count: readyForCloseout.length,
              ready_for_retirement_count: readyForRetirement.length,
            },
          },
          runtime: {
            broker_service: {
              git_commit: runtimeContext.brokerService?.gitCommit ?? null,
              name: runtimeContext.brokerService?.name ?? null,
              version: runtimeContext.brokerService?.version ?? null,
            },
            delivery_project_identifier:
              runtimeContext.deliveryProjectIdentifier ?? null,
            openproject_runtime: {
              cluster_domain:
                runtimeContext.openProjectRuntime?.clusterDomain ?? null,
              host: runtimeContext.openProjectRuntime?.host ?? null,
              namespace: runtimeContext.openProjectRuntime?.namespace ?? null,
              service_name:
                runtimeContext.openProjectRuntime?.serviceName ?? null,
            },
          },
        };

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: assignableResult.project.recordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.session_bootstrap.read",
          outcome: "success",
          status: "ok",
        });

        return toDeliverySessionBootstrapProjection(projection);
      } catch (error) {
        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: "openproject://projects/workspace-delivery-art",
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.session_bootstrap.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliverySessionWorkflowHealth({
      callerId,
      correlationId,
    }) {
      try {
        const result = await openProjectClient.getDeliveryWorkflowHealth();

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: `openproject://projects/${result.project.identifier}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.session_workflow_health.read",
          outcome: "success",
          status: result.workflow_health?.summary?.healthy ? "healthy" : "drift_detected",
        });

        return toDeliverySessionWorkflowHealthProjection({
          portfolioSummary: result.portfolio_summary,
          project: result.project,
          workflowHealth: result.workflow_health,
        });
      } catch (error) {
        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: "openproject://projects/workspace-delivery-art",
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.session_workflow_health.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryProjectQualityPack({
      callerId,
      correlationId,
    }) {
      try {
        const result = await openProjectClient.getDeliveryProjectQualityPack();

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: `openproject://projects/${result.project.identifier}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.project_quality_pack.read",
          outcome: "success",
          status:
            result.qualityPack?.summary?.roadmap_projection_drift_count ||
            result.qualityPack?.summary?.pm2_projection_drift_count
              ? "drift_detected"
              : "healthy",
        });

        return toDeliveryProjectQualityPackProjection({
          project: result.project,
          qualityPack: result.qualityPack,
        });
      } catch (error) {
        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: "openproject://projects/workspace-delivery-art",
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.project_quality_pack.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryExecutionSummary({
      callerId,
      correlationId,
      deliveryId,
      includeDone = true,
      includeParked = false,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryExecutionSummary({
          includeDone,
          includeParked,
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.execution_summary.read",
          include_done: includeDone,
          include_parked: includeParked,
          outcome: "success",
          status: result.executionSummary?.epic?.status ?? "unknown",
        });

        return toExecutionSummaryProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.execution_summary.read",
          include_done: includeDone,
          include_parked: includeParked,
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    readDeliveryOperatingSummary({ callerId } = {}) {
      return readPackageStatusSummary("operating", callerId);
    },

    readDeliveryRetainedSummary({ callerId } = {}) {
      return readPackageStatusSummary("retained", callerId);
    },

    async readDeliveryExecutionPI(selection) {
      if (!executionPIReader) {
        throw new HttpError(503, "delivery_execution_pi_unavailable", "The PI board data source is unavailable.");
      }
      let source;
      try {
        source = await executionPIReader(selection);
      } catch (error) {
        if (error.statusCode === 403) throw new HttpError(403, "delivery_execution_pi_forbidden", "Delivery work is unavailable to this connection.");
        throw new HttpError(503, "delivery_execution_pi_unavailable", "The PI board data source is unavailable.");
      }
      const page = projectExecutionPISource(source, selection);
      const recordIds = executionPIActiveRoots(page);
      const active = recordIds.length ? await openProjectClient.listDeliveryScopedInitiatives({ recordIds }) : [];
      return projectExecutionPIBoard(page, active);
    },

    async listDeliveryRegisterSummaries({ callerId, cursor = null, search = "", status = null }) {
      const scope = createHash("sha256").update(JSON.stringify([callerId, search, status])).digest("hex");
      const invalid = () => new HttpError(400, "delivery_register_page_invalid", "Refresh the first Delivery register page.");
      const changed = () => new HttpError(409, "delivery_register_changed", "Delivery records changed. Refresh the first register page.");
      const list = page => openProjectClient.listDeliveryRegisterPage({ limit: 25, page, search, status, summaryOnly: true });
      let position = null;
      if (cursor !== null) {
        try {
          if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw Error();
          position = JSON.parse(Buffer.from(cursor, "base64url").toString());
          if (Object.keys(position).sort().join(",") !== "anchor,offset,scope,total" || position.scope !== scope ||
              !Number.isSafeInteger(position.offset) || position.offset < 1 ||
              !Number.isSafeInteger(position.total) || position.total < 0 ||
              typeof position.anchor !== "string" || position.anchor.length > 512) throw Error();
        } catch { throw invalid(); }
        const previous = await list(position.offset);
        if (previous.page.total !== position.total || previous.page.anchor !== position.anchor) throw changed();
      }
      const page = await list(position ? position.offset + 1 : 1);
      if (position && position.total !== page.page.total) throw changed();
      const rows = page.targets.map(target => {
        if (!Number.isSafeInteger(target.recordId) || target.recordId < 1 ||
            target.recordRef !== `openproject://work_packages/${target.recordId}` ||
            typeof target.title !== "string" || !target.title.trim() ||
            !["new", "ready", "in-progress", "blocked", "done", "parked", "retired"].includes(target.status) ||
            (status !== null && status !== target.status)) {
          throw new HttpError(502, "delivery_register_summary_invalid", "The owner returned an invalid Delivery package summary.");
        }
        return {
          id: target.recordId, record_ref: target.recordRef, title: target.title, status: target.status,
        };
      });
      const next = page.page.has_more ? Buffer.from(JSON.stringify({
        scope, offset: page.page.number, total: page.page.total, anchor: page.page.anchor,
      })).toString("base64url") : null;
      return { schema_version: 1, workflow_id: "delivery-register-summaries", rows, next_cursor: next, mutation_authority: "none" };
    },

    async listDeliveryRegisterPage({ callerId, correlationId, cursor = null, deliveryId = null, scope = "history" }) {
      if (!["current", "history"].includes(scope) || (deliveryId !== null && scope !== "history")) {
        throw new HttpError(400, "delivery_register_selection_invalid", "Select a Delivery root page or an exact package.");
      }
      if(deliveryId!==null){
        const id=parseDeliveryId(deliveryId);
        if(!id||cursor!==null)throw new HttpError(400,"delivery_register_selection_invalid","Select one exact Delivery package.");
        const targets=await openProjectClient.listPrototypeDeliveryApplicationTargets({includeOverviewMetadata:true,recordIds:[id]});
        if(targets.length!==1||targets[0].recordId!==id)throw new HttpError(404,"delivery_register_original_missing","The selected original Delivery package is unavailable.");
        return {...await this.listDeliveryConsoleOverview({callerId,correlationId,targets}),register_page:{next_cursor:null,source_total:1,scope:"exact-package",selected_id:deliveryId}};
      }
      let previous = null;
      if(cursor !== null){
        try{
          if(cursor.length>2048||!/^[A-Za-z0-9_-]+$/.test(cursor))throw Error();
          previous=JSON.parse(Buffer.from(cursor,"base64url").toString());
          const keys = scope === "current" ? "anchor,offset,scope,total" : "anchor,offset,total";
          if(Object.keys(previous).sort().join(",")!==keys||(previous.scope??"history")!==scope||
            !Number.isSafeInteger(previous.offset)||previous.offset<1||!Number.isSafeInteger(previous.total)||previous.total<0||typeof previous.anchor!=="string"||previous.anchor.length>512)throw Error();
        }catch{throw new HttpError(400,"delivery_register_page_invalid","Refresh the first Delivery register page.");}
        const anchor=await openProjectClient.listDeliveryRegisterPage({includeOverviewMetadata:true,scope,limit:25,page:previous.offset});
        if(anchor.page.total!==previous.total||anchor.page.anchor!==previous.anchor)throw new HttpError(409,"delivery_register_changed","Delivery source changed. Refresh the first register page.");
      }
      const page=await openProjectClient.listDeliveryRegisterPage({includeOverviewMetadata:true,scope,limit:25,page:previous?previous.offset+1:1});
      if(previous&&page.page.total!==previous.total)throw new HttpError(409,"delivery_register_changed","Delivery source changed. Refresh the first register page.");
      if (scope === "current" && page.targets.some(target => ["done", "retired", "parked"].includes(target.status))) {
        throw new HttpError(502, "delivery_register_scope_invalid", "The owner returned a package outside the Current register.");
      }
      const overview=await this.listDeliveryConsoleOverview({callerId,correlationId,targets:page.targets});
      const next=page.page.has_more?Buffer.from(JSON.stringify({
        offset:page.page.number,total:page.page.total,anchor:page.page.anchor,
        ...(scope === "current" ? { scope } : {}),
      })).toString("base64url"):null;
      return {...overview,register_page:{next_cursor:next,source_total:page.page.total,scope:scope === "current" ? "current-root-scan-page" : "root-scan-page"}};
    },

    async listDeliveryConsoleOverview({ callerId, correlationId, targets: scopedTargets = null, operatingOnly = false, planningOnly = false, planningPI = null,
      planningFocus = null, refreshPlanning = false }) {
      const focusedId = planningFocus ? Number(planningFocus.slice(9)) : null;
      const targets = scopedTargets ?? await openProjectClient.listPrototypeDeliveryApplicationTargets({
        includeOverviewMetadata: true, ...(planningOnly ? { currentOnly: true } : operatingOnly ? { operatingOnly: true } : {}),
        ...(focusedId === null ? {} : {recordIds:[focusedId]}),
      });
      if (!Array.isArray(targets) || targets.length > 8192) throw new HttpError(502, "delivery_overview_limit", "Delivery overview exceeds its bounded root limit.");
      const seen = new Set();
      let roots = targets.map(target => {
        if (!Number.isSafeInteger(target.recordId) || target.recordId < 1 || seen.has(target.recordId) ||
            target.recordRef !== `openproject://work_packages/${target.recordId}` ||
            !["new", "ready", "in-progress", "blocked", "done", "parked", "retired"].includes(target.status)) {
          throw new HttpError(502, "delivery_overview_identity", "Delivery overview target identity is invalid.");
        }
        seen.add(target.recordId);
        return { id: target.recordId, record_ref: target.recordRef, subject: target.title,
          status: target.status, owner_repo: target.ownerRepo ?? null, record_version: target.recordVersion,
          initiative_family: target.overview?.initiative_family ?? null,
          target_pi: target.overview?.target_pi ?? null, architecture_anchor_ref: target.overview?.architecture_anchor_ref ?? null,
          required_upstream_ref: target.overview?.required_upstream_ref ?? null };
      });
      if (planningOnly && roots.some(root => ["done", "parked", "retired"].includes(root.status))) {
        throw new HttpError(502, "delivery_planning_scope_invalid", "The owner returned a package outside current PI Planning.");
      }
      if (operatingOnly && roots.some(root => ["done", "retired"].includes(root.status))) {
        throw new HttpError(502, "delivery_operating_scope_invalid", "The owner returned a package outside current Delivery work.");
      }
      if (focusedId !== null && (roots.length !== 1 || roots[0].id !== focusedId)) {
        throw new HttpError(404, "delivery_planning_focus_unavailable", "The selected Epic is unavailable for current planning.");
      }
      let planningScope;
      if (planningOnly && planningPI) {
        const index = await currentPlanningIndex(roots, refreshPlanning);
        const selected = index.projectsByPI.get(planningPI);
        roots = roots.filter(root => root.target_pi === planningPI || selected?.has(root.id) || index.unassigned.has(root.id));
        planningScope = { target_pi: planningPI, indexed_at: index.indexed_at };
      } else if (planningOnly && refreshPlanning) {
        // The complete read refreshes this caller's view after a mutation.
        // Any subsequent scoped board must recompute its membership as well.
        planningIndex = null;
      }
      const active = roots.filter(root => !["done", "retired"].includes(root.status));
      const activeIds = new Set(active.map(root => root.id));
      const activeById = new Map(active.map(root => [root.id, root]));
      // Preserve the complete cross-project active and parked board. Terminal child
      // graphs are unrelated to its counts or eligibility and stay with their
      // exact package inspection/readiness workflows instead of every poll.
      const initiatives = active.length ? await openProjectClient.listDeliveryScopedInitiatives({
        recordIds: [...activeIds], ...(planningScope || planningFocus ? { planningFacts: true } : {}),
      }) : [];
      if (!Array.isArray(initiatives) || initiatives.length !== active.length) throw new HttpError(502, "delivery_overview_scope", "Active Delivery scope is incomplete.");
      for (const item of initiatives) {
        const root = activeById.get(item.epic?.id);
        if (!root || item.epic.record_ref !== root.record_ref || item.epic.status !== root.status) {
          throw new HttpError(502, "delivery_overview_changed", "Delivery package changed during the overview read; refresh canonical truth.");
        }
        activeById.delete(root.id);
      }
      // Cheap local custody read, not per-item source/Git/provider inspection.
      // Only expose sessions belonging to this authenticated broker caller.
      const inventory = workSessionStore?.sessionInventory();
      const sessions = inventory?.sessions ?? null;
      if (sessions && sessions.length > 8192) throw new HttpError(502, "delivery_session_overview_limit", "Delivery session overview exceeds its bounded limit.");
      for (const item of initiatives) {
        const scoped = sessions?.filter(session => session.delivery_id === toDeliveryId(item.epic.id) && session.caller_id === callerId) ?? [];
        if (inventory?.unavailable.has(null) || inventory?.unavailable.has(toDeliveryId(item.epic.id))) {
          item.work_session_read_unavailable = true;
        }
        item.work_sessions = sessions === null ? null : scoped.map(session => ({
          session_id: session.session_id,
          work_item_ids: session.covered_work_item_ids,
          updated_at: session.updated_at,
          state: "recorded",
        }));
        const navigation = item.execution_navigation;
        if (navigation && scoped.length) {
          const descendants = new Map();
          const visit = node => { descendants.set(`work-item-${node.id}`, node); for (const child of node.children ?? []) visit(child); };
          visit(item.execution_tree);
          const heldTargets = new Set([...navigation.blocked_work_item_ids, ...(navigation.held_work_item_ids ?? []), ...(navigation.deferred_work_item_ids ?? [])]);
          const openSessionTargets = [...new Set(scoped.flatMap(session => session.covered_work_item_ids))]
            .map(id => descendants.get(id)).filter(node => node && !heldTargets.has(node.id) &&
              !["done", "retired", "parked"].includes(node.status));
          if (openSessionTargets.length && !["done", "retired", "parked"].includes(item.epic.status)) {
            navigation.workflow_phase = "execution";
            if (["New", "Ready"].includes(navigation.package_posture)) navigation.package_posture = "In Progress";
          }
        }
      }
      audit?.emit({ caller: { id: callerId }, correlation_id: correlationId, event_type: "delivery.initiatives.read",
        backend: { result: "read", system: "openproject", target_ref: "openproject://projects/workspace-delivery-art" },
        include_done: !planningOnly && !operatingOnly, include_inactive: !planningOnly, view: planningOnly ? "planning" : operatingOnly ? "operating" : "console", outcome: "success", status: "ok" });
      return { schema_version: 1, workflow_id: "delivery-console-overview", project: { identifier: "workspace-delivery-art" },
        roots, operational_initiatives: initiatives, deferred_history_refs: roots.filter(root => !activeIds.has(root.id)).map(root => root.record_ref),
        ...(operatingOnly ? { inventory_scope: "operating" } : {}),
        ...(planningScope ? { planning_scope: planningScope } : {}),
        ...(planningFocus ? { planning_focus: planningFocus } : {}), mutation_authority: "none" };
    },

    async listDeliveryInitiatives({
      callerId,
      correlationId,
      includeDone = true,
      includeInactive = false,
    }) {
      try {
        const result = await openProjectClient.listDeliveryInitiatives({
          includeDone,
          includeInactive,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: `openproject://projects/${result.project.identifier}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.initiatives.read",
          include_done: includeDone,
          include_inactive: includeInactive,
          outcome: "success",
          status: "ok",
        });

        return toDeliveryInitiativesProjection(result);
      } catch (error) {
        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: "openproject://projects/workspace-delivery-art",
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiatives.read",
          include_done: includeDone,
          include_inactive: includeInactive,
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryPlanningSummary({
      callerId,
      correlationId,
      deliveryId,
      includeDone = false,
      includeInactive = false,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryPlanningSummary({
          includeDone,
          includeInactive,
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.planning.read",
          include_done: includeDone,
          include_inactive: includeInactive,
          outcome: "success",
          status: result.planningSummary?.epic?.status ?? "unknown",
        });

        return toDeliveryPlanningProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.planning.read",
          include_done: includeDone,
          include_inactive: includeInactive,
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryPiObjectives({
      callerId,
      correlationId,
      deliveryId,
      targetPi = null,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryPiObjectives({
          recordId,
          targetPi,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.pi_objectives.read",
          outcome: "success",
          status: result.piObjectives?.epic?.status ?? "unknown",
          target_pi: targetPi,
        });

        return toDeliveryPiObjectivesProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.pi_objectives.read",
          outcome: "failure",
          status: "read_failed",
          target_pi: targetPi,
        });

        throw error;
      }
    },

    async getDeliveryCloseoutReadiness({
      callerId,
      correlationId,
      deliveryId,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryCloseoutReadiness({
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.closeout_readiness.read",
          outcome: "success",
          status: result.closeoutReadiness?.epic?.status ?? "unknown",
        });

        return toDeliveryCloseoutReadinessProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.closeout_readiness.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryInitiativeReviewPack({
      callerId,
      correlationId,
      deliveryId,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryInitiativeReviewPack({
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.initiative_review_pack.read",
          outcome: "success",
          status: result.reviewPack?.epic?.status ?? "unknown",
        });

        return toDeliveryInitiativeReviewPackProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiative_review_pack.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryInitiativeActiveSessionPacket({
      callerId,
      correlationId,
      deliveryId,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryInitiativeActiveSessionPacket({
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.initiative_active_session_packet.read",
          outcome: "success",
          status: result.activeSessionPacket?.initiative?.status ?? "unknown",
        });

        return toDeliveryInitiativeActiveSessionPacketProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiative_active_session_packet.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryInitiativeEvidencePacket({
      callerId,
      correlationId,
      deliveryId,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryInitiativeEvidencePacket({
          recordId,
        });

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.initiative_evidence_packet.read",
          outcome: "success",
          status: result.evidencePacket?.initiative?.status ?? "unknown",
        });

        return toDeliveryInitiativeEvidencePacketProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiative_evidence_packet.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryWorkItemContinuationContext({
      callerId,
      correlationId,
      includeCompletedChildEvidence = false,
      includeRecordedCompletion = false,
      workItemId,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryWorkItemContinuationContext({
          recordId,
          ...(includeRecordedCompletion ? { includeRecordedCompletion } : {}),
        });
        assertExecutableContinuationTarget(result);

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          delivery_ref: result.deliveryRecordRef,
          event_type: "delivery.work_item.continuation_context.read",
          outcome: "success",
          status: result.continuationContext?.target_item?.status ?? "unknown",
        });

        const projection = toWorkItemContinuationContextProjection(result);
        const evidence = includeCompletedChildEvidence && result.continuationContext.target_item?.type === "Feature"
          ? await readCompletedChildReviewLinks({
            context: result.continuationContext, deliveryId: projection.delivery_id,
            store: workSessionStore, resolveArtifact: resolveDeliveryArtArtifact,
            listReferences: openProjectClient.listFinalizedDeliveryReviewReferences,
          }) : null;
        // Local custody answers this even when the source executor is offline or the item has no repository.
        return {
          ...projection,
          source_session_present: workSessionStore
            ? workSessionStore.readByAlias(projection.work_item_id) !== null
            : null,
          ...(evidence ? { completed_child_evidence: evidence } : {}),
        };
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.continuation_context.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async getDeliveryWorkItemStatus({ callerId, correlationId, workItemId }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) return null;

      try {
        const result = await openProjectClient.getDeliveryWorkItemStatus({ recordId });
        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: { id: callerId },
          correlation_id: correlationId,
          event_type: "delivery.work_item.status.read",
          outcome: "success",
          status: result.status,
        });
        return {
          status: result.status,
          work_item_id: toWorkItemId(recordId),
          workflow_id: "delivery-work-item-status",
        };
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }
        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: { id: callerId },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.status.read",
          outcome: "failure",
          status: "read_failed",
        });
        throw error;
      }
    },

    async getDeliveryWorkItemEvidencePacket({
      callerId,
      correlationId,
      workItemId,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.getDeliveryWorkItemEvidencePacket({
          recordId,
        });
        assertExecutableContinuationTarget(result);

        audit.emit({
          backend: {
            result: "read",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          delivery_ref: result.deliveryRecordRef,
          event_type: "delivery.work_item.evidence_packet.read",
          outcome: "success",
          status: result.evidencePacket?.target_item?.status ?? "unknown",
        });

        return toWorkItemEvidencePacketProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.evidence_packet.read",
          outcome: "failure",
          status: "read_failed",
        });

        throw error;
      }
    },

    async recordDeliverySystemDemo({
      callerId,
      correlationId,
      deliveryId,
      demoDate,
      demoEvidence,
      demoFollowUp,
      demoOutcome,
      demoSummary,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.recordDeliverySystemDemo({
          demoDate,
          demoEvidence,
          demoFollowUp,
          demoOutcome,
          demoSummary,
          recordId,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.epic.recordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.system_demo.recorded",
          outcome: "success",
          status: "recorded",
        });

        return toDeliverySystemDemoProjection(result, recordId);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.system_demo.recorded",
          outcome: "failure",
          status: "record_failed",
        });

        throw error;
      }
    },

    async recordDeliveryInspectAndAdapt({
      actionItems,
      callerId,
      correlationId,
      deliveryId,
      inspectDate,
      inspectFollowUp,
      inspectSummary,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.recordDeliveryInspectAndAdapt({
          actionItems,
          inspectDate,
          inspectFollowUp,
          inspectSummary,
          recordId,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.epic.recordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.inspect_and_adapt.recorded",
          outcome: "success",
          status: "recorded",
        });

        return toDeliveryInspectAndAdaptProjection(result, recordId);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.inspect_and_adapt.recorded",
          outcome: "failure",
          status: "record_failed",
        });

        throw error;
      }
    },

    async recordDeliveryPiReview({
      callerId,
      correlationId,
      deliveryId,
      piReviewDate,
      reviews,
      targetPi,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.recordDeliveryPiReview({
          piReviewDate,
          recordId,
          reviews,
          targetPi,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.epic.recordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.pi_review.recorded",
          outcome: "success",
          status: "recorded",
          target_pi: targetPi ?? null,
        });

        return toDeliveryPiReviewProjection(result, recordId);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.pi_review.recorded",
          outcome: "failure",
          status: "record_failed",
          target_pi: targetPi ?? null,
        });

        throw error;
      }
    },

    async closeDeliveryInitiative({
      actionItems,
      callerId,
      changedSurfaces,
      completionNote,
      completionSummary,
      correlationId,
      deliveryId,
      demoDate,
      demoEvidence,
      demoFollowUp,
      demoOutcome,
      demoSummary,
      inspectDate,
      inspectFollowUp,
      inspectSummary,
      residualFollowUp,
      testResultEvidence,
      validationEvidence,
    }) {
      const recordId = parseDeliveryId(deliveryId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.closeDeliveryInitiative({
          actionItems,
          changedSurfaces,
          completionNote,
          completionSummary,
          demoDate,
          demoEvidence,
          demoFollowUp,
          demoOutcome,
          demoSummary,
          inspectDate,
          inspectFollowUp,
          inspectSummary,
          recordId,
          residualFollowUp,
          testResultEvidence,
          validationEvidence,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.initiative.closed",
          outcome: "success",
          status: result.deliveryInitiative?.status ?? "unknown",
        });

        const sourceCloseoutReceipt = await closeSourceProposalAfterDelivery({
          callerId,
          closeoutNotes: completionSummary,
          correlationId,
          result,
        });

        return toDeliveryInitiativeCloseProjection(
          result,
          recordId,
          sourceCloseoutReceipt,
        );
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiative.closed",
          outcome: "failure",
          status: "close_failed",
        });

        throw error;
      }
    },

    async completeDeliveryWorkItem({
      callerId,
      changedSurfaces,
      completionNote,
      completionSummary,
      correlationId,
      residualFollowUp,
      testResultArtifact,
      testResultEvidence,
      validationEvidence,
      workItemId,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const wgcfArtReadiness = await enforceWgcfArtReadiness({
          callerId,
          correlationId,
          operation: "complete",
          recordId,
        });
        const result = await openProjectClient.completeDeliveryWorkItem({
          changedSurfaces,
          completionNote,
          completionSummary,
          recordId,
          residualFollowUp,
          testResultArtifact,
          testResultEvidence,
          validationEvidence,
        });

        audit.emit({
          attachments_added: result.attachmentsAdded.length,
          attachments_replaced: result.attachmentsReplaced.length,
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.workPackage.recordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changes ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.completed",
          outcome: "success",
          status: result.workPackage?.status ?? "unknown",
        });

        return {
          ...toWorkItemCompleteProjection(result),
          ...(wgcfArtReadiness ? { wgcf_art_readiness: wgcfArtReadiness } : {}),
        };
      } catch (error) {
        if (isWgcfArtReadinessError(error)) {
          throw error;
        }

        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.completed",
          outcome: "failure",
          status: "completion_failed",
        });

        throw error;
      }
    },

    async closeStaleOpenDeliveryWorkItem({
      callerId,
      changedSurfaces,
      completionNote,
      completionSummary,
      correlationId,
      residualFollowUp,
      staleOpenJustification,
      testResultArtifact,
      testResultEvidence,
      validationEvidence,
      workItemId,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const wgcfArtReadiness = await enforceWgcfArtReadiness({
          callerId,
          correlationId,
          operation: "stale-open-close",
          recordId,
        });
        const result = await openProjectClient.closeStaleOpenDeliveryWorkItem({
          changedSurfaces,
          completionNote,
          completionSummary,
          recordId,
          residualFollowUp,
          staleOpenJustification,
          testResultArtifact,
          testResultEvidence,
          validationEvidence,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.workPackage.recordRef,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          event_type: "delivery.work_item.stale_open_close.recorded",
          outcome: "success",
          status: result.workPackage?.status ?? "unknown",
        });

        return {
          ...toWorkItemStaleOpenCloseProjection(result),
          ...(wgcfArtReadiness ? { wgcf_art_readiness: wgcfArtReadiness } : {}),
        };
      } catch (error) {
        if (isWgcfArtReadinessError(error)) {
          throw error;
        }

        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.stale_open_close.recorded",
          outcome: "failure",
          status: "record_failed",
        });

        throw error;
      }
    },

    async createDeliveryWorkItem({
      acceptanceCriteria,
      actualBusinessValue,
      assigneeLogin,
      callerId,
      definitionOfDone,
      definitionOfReady,
      correlationId,
      deliveryTeam,
      description,
      dueDate,
      estimatedWork,
      executionClassification,
      iteration,
      nfrCategory,
      ownerRepo,
      parentWorkItemId,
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
      subject,
      targetPi,
      type,
      workNote,
      wsjfJobSize,
      wsjfRiskReductionOpportunityEnablement,
      wsjfTimeCriticality,
      wsjfUserBusinessValue,
    }) {
      const parentRecordId = parseWorkItemId(parentWorkItemId);
      if (!parentRecordId) {
        return null;
      }

      try {
        const result = await openProjectClient.createDeliveryWorkItem({
          acceptanceCriteria,
          actualBusinessValue,
          assigneeLogin,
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
          parentRecordId,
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
          subject,
          targetPi,
          type,
          workNote,
          workNoteAuthor: callerId,
          wsjfJobSize,
          wsjfRiskReductionOpportunityEnablement,
          wsjfTimeCriticality,
          wsjfUserBusinessValue,
        });

        audit.emit({
          backend: {
            result: "created",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.creationApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.created",
          outcome: "success",
          parent_ref: `openproject://work_packages/${parentRecordId}`,
          status: result.workItem?.status ?? "unknown",
        });

        return toWorkItemCreateProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${parentRecordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.created",
          outcome: "failure",
          status: "create_failed",
        });

        throw error;
      }
    },

    async updateDeliveryInitiative({
      architectureAnchorRef,
      assigneeLogin,
      businessObjective,
      callerId,
      correlationId,
      description,
      inspectAndAdaptActions,
      initiativeFamily,
      lineageRole,
      nfrCategory,
      ownerRepo,
      pm2Phase,
      recordId,
      responsibleLogin,
      requiredUpstreamRef,
      sponsor,
      status,
      subject,
      successCriteria,
      systemDemoEvidence,
      targetPi,
      workNote,
    }) {
      const deliveryRecordId = parseDeliveryId(recordId);
      if (!deliveryRecordId) {
        return null;
      }

      try {
        const result = await openProjectClient.updateDeliveryInitiative({
          architectureAnchorRef,
          assigneeLogin,
          businessObjective,
          description,
          inspectAndAdaptActions,
          initiativeFamily,
          lineageRole,
          nfrCategory,
          ownerRepo,
          pm2Phase,
          recordId: deliveryRecordId,
          responsibleLogin,
          requiredUpstreamRef,
          sponsor,
          status,
          subject,
          successCriteria,
          systemDemoEvidence,
          targetPi,
          workNote,
          workNoteAuthor: callerId,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.initiative.governance_updated",
          outcome: "success",
          status: result.deliveryInitiative?.status ?? "unknown",
        });

        return toDeliveryInitiativeProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${deliveryRecordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.initiative.governance_updated",
          outcome: "failure",
          status: "initiative_update_failed",
        });

        throw error;
      }
    },

    async applyDeliveryPlan({
      callerId,
      correlationId,
      plan,
      recordId,
      reconcileDecision,
      reconcileMissing,
      reconcileReason,
      reconcileRetirementReason,
      reconcileReviewDate,
    }) {
      const deliveryRecordId = parseDeliveryId(recordId);
      if (!deliveryRecordId) {
        return null;
      }

      try {
        const result = await openProjectClient.applyDeliveryPlan({
          plan,
          recordId: deliveryRecordId,
          reconcileDecision,
          reconcileMissing,
          reconcileReason,
          reconcileRetirementReason,
          reconcileReviewDate,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.deliveryRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: [
            ...Object.keys(result.planResult?.epic?.changes ?? {}),
            `created:${result.planResult?.summary?.created_count ?? 0}`,
            `updated:${result.planResult?.summary?.updated_count ?? 0}`,
            `reused:${result.planResult?.summary?.reused_count ?? 0}`,
            `deferred:${result.planResult?.summary?.deferred_count ?? 0}`,
            `retired:${result.planResult?.summary?.retired_count ?? 0}`,
          ],
          correlation_id: correlationId,
          event_type: "delivery.plan.applied",
          outcome: "success",
          status: "plan_applied",
        });

        return toDeliveryPlanProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${deliveryRecordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.plan.applied",
          outcome: "failure",
          status: "plan_apply_failed",
        });

        throw error;
      }
    },

    async repairDeliveryPlan({
      callerId,
      correlationId,
      recordId,
      repairs,
      reviewedPICarryover = false,
    }) {
      const deliveryRecordId = parseDeliveryId(recordId);
      if (!deliveryRecordId) {
        return null;
      }

      try {
        const updated = [];
        let deliveryRecordRef = null;
        let epic = null;

        for (const repair of repairs) {
          const targetRecordId = parseWorkItemId(repair.targetWorkItemId);
          if (!targetRecordId) {
            throw new OpenProjectError(
              "validation_failure",
              `Planning repair target ${repair.targetWorkItemId} is not a valid work item id.`,
              422,
              "planning_repair_target_invalid",
            );
          }

          const contextResult = await openProjectClient.getDeliveryWorkItemContinuationContext({
            recordId: targetRecordId,
          });

          if (contextResult.deliveryRecordId !== deliveryRecordId) {
            throw new OpenProjectError(
              "validation_failure",
              `Work item ${repair.targetWorkItemId} does not belong to initiative ${recordId}.`,
              422,
              "planning_repair_target_outside_initiative",
            );
          }

          deliveryRecordRef = contextResult.deliveryRecordRef;
          epic = contextResult.continuationContext?.delivery_epic ?? epic;

          const targetItem = contextResult.continuationContext?.target_item;
          if (!targetItem) {
            throw new OpenProjectError(
              "validation_failure",
              `Work item ${repair.targetWorkItemId} is missing continuation target metadata.`,
              422,
              "planning_repair_target_context_missing",
            );
          }

          if (targetItem.type === "Epic") {
            throw new OpenProjectError(
              "validation_failure",
              `Planning repair targets must be descendant work items, not the initiative epic ${repair.targetWorkItemId}.`,
              422,
              "planning_repair_target_epic_invalid",
            );
          }

          const currentStatus = String(targetItem.status || "").trim().toLowerCase();
          if (currentStatus === "done" || currentStatus === "retired") {
            throw new OpenProjectError(
              "validation_failure",
              `Planning repair cannot target terminal work item ${repair.targetWorkItemId}.`,
              422,
              "planning_repair_target_terminal",
            );
          }
          if (repair.expectedTargetPi !== undefined &&
              (targetItem.target_pi !== repair.expectedTargetPi || currentStatus !== repair.expectedStatus)) {
            throw new OpenProjectError("update_conflict", "The reviewed PI assignment or work status changed.", 409, "delivery_pi_carryover_changed");
          }

          const openChildItems = contextResult.continuationContext?.open_child_items ?? [];
          const planningPostureBefore = compactPlanningPosture(targetItem);
          const workNote = renderPlanningRepairWorkNote({
            action: repair.action,
            reason: repair.reason,
            workNote: repair.workNote,
          });

          let updateInput;
          if (repair.action === "retarget") {
            updateInput = {
              assigneeLogin: repair.assigneeLogin,
              clearAssignee: repair.clearAssignee,
              clearResponsible: repair.clearResponsible,
              deliveryTeam: repair.deliveryTeam,
              iteration: repair.iteration,
              ownerRepo: repair.ownerRepo,
              riskDisposition: repair.riskDisposition,
              riskOwner: repair.riskOwner,
              riskReviewDate: repair.riskReviewDate,
              roamState: repair.roamState,
              responsibleLogin: repair.responsibleLogin,
              status: repair.status,
              targetPi: repair.targetPi,
              workNote,
            };
          } else if (repair.action === "decommit") {
            if (DELIVERY_TARGET_PI_REQUIRED_TYPES.has(targetItem.type)) {
              throw new OpenProjectError(
                "validation_failure",
                `${targetItem.type} cannot be decommitted to backlog posture; retarget, complete, retire, or move it instead.`,
                422,
                "planning_repair_decommit_forbidden_type",
              );
            }

            if (openChildItems.length > 0) {
              throw new OpenProjectError(
                "validation_failure",
                `Work item ${repair.targetWorkItemId} still has open child scope and cannot decommit to backlog posture.`,
                422,
                "planning_repair_decommit_open_children",
              );
            }

            updateInput = {
              clearTargetPi: true,
              iteration: DELIVERY_BACKLOG_ITERATION_LABEL,
              status: "new",
              workNote,
            };
          } else {
            updateInput = {
              assigneeLogin: repair.assigneeLogin,
              clearAssignee: repair.clearAssignee,
              clearResponsible: repair.clearResponsible,
              deliveryTeam: repair.deliveryTeam,
              iteration: repair.iteration,
              ownerRepo: repair.ownerRepo,
              riskDisposition: repair.riskDisposition,
              riskOwner: repair.riskOwner,
              riskReviewDate: repair.riskReviewDate,
              roamState: repair.roamState,
              responsibleLogin: repair.responsibleLogin,
              status: repair.status,
              targetPi: repair.targetPi,
              clearTargetPi: repair.clearTargetPi,
              workNote,
            };
          }

          const result = await openProjectClient.updateDeliveryWorkItem({
            ...updateInput,
            ...(repair.expectedTargetPi !== undefined ? { expectedTargetPi: repair.expectedTargetPi, expectedStatus: repair.expectedStatus } : {}),
            reviewedPICarryover,
            allowTerminalChildCloseoutRepair:
              repair.action === "execution_posture_correction" &&
              openChildItems.length === 0,
            recordId: targetRecordId,
          });

          updated.push({
            action: repair.action,
            changes_applied: result.changesApplied,
            planning_posture_before: planningPostureBefore,
            reason: repair.reason,
            work_item: result.workItem,
            work_item_id: toWorkItemId(result.workItemRecordId),
            work_item_record_ref: result.workItemRecordRef,
          });
        }

        const byAction = countPlanningRepairActions(updated);
        const repairResult = {
          epic: epic
            ? {
                id: epic.id,
                record_ref: epic.record_ref,
                status: epic.status,
                subject: epic.subject,
                target_pi: epic.target_pi ?? null,
                type: epic.type,
              }
            : null,
          repairs: updated,
          summary: {
            by_action: byAction,
            repair_count: updated.length,
            updated_count: updated.length,
          },
        };

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: deliveryRecordRef ?? `openproject://work_packages/${deliveryRecordId}`,
          },
          caller: {
            id: callerId,
          },
          changed_fields: [
            `repairs:${updated.length}`,
            `retarget:${byAction.retarget}`,
            `decommit:${byAction.decommit}`,
            `execution_posture_correction:${byAction.execution_posture_correction}`,
          ],
          correlation_id: correlationId,
          event_type: "delivery.plan.repaired",
          outcome: "success",
          status: "planning_repair_applied",
        });

        return toDeliveryPlanningRepairProjection({
          deliveryRecordId,
          deliveryRecordRef,
          repairResult,
        });
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${deliveryRecordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.plan.repaired",
          outcome: "failure",
          status: "planning_repair_failed",
        });

        throw error;
      }
    },

    async updateDeliveryWorkItem({
      acceptanceCriteria,
      actualBusinessValue,
      assigneeLogin,
      callerId,
      clearAssignee = false,
      clearDescription = false,
      clearDueDate = false,
      clearEstimatedWork = false,
      clearRemainingWork = false,
      clearResponsible = false,
      clearStartDate = false,
      clearTargetPi = false,
      correlationId,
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
      piPreparation,
      piObjectiveType,
      piObjectiveReviewOutcome,
      plannedBusinessValue,
      remainingWork,
      requireUnstartedRepositoryCorrection = false,
      responsibleLogin,
      riskDisposition,
      riskOwner,
      riskReviewDate,
      roamState,
      startDate,
      status,
      subject,
      targetPi,
      workItemId,
      workNote,
      wsjfJobSize,
      wsjfRiskReductionOpportunityEnablement,
      wsjfTimeCriticality,
      wsjfUserBusinessValue,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const update = () => openProjectClient.updateDeliveryWorkItem({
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
          ...(piPreparation ? { piPreparation } : {}),
          piObjectiveType,
          piObjectiveReviewOutcome,
          plannedBusinessValue,
          recordId,
          remainingWork,
          ...(requireUnstartedRepositoryCorrection ? { requireUnstartedRepositoryCorrection } : {}),
          responsibleLogin,
          riskDisposition,
          riskOwner,
          riskReviewDate,
          roamState,
          startDate,
          status,
          subject,
          targetPi,
          workNote,
          workNoteAuthor: callerId,
          wsjfJobSize,
          wsjfRiskReductionOpportunityEnablement,
          wsjfTimeCriticality,
          wsjfUserBusinessValue,
        });

        let result;
        if (requireUnstartedRepositoryCorrection) {
          if (!workSessionStore) {
            throw new HttpError(503, "delivery_repository_session_unavailable", "Work Session records could not be checked. Try again before changing the repository.");
          }
          const target = toWorkItemId(recordId);
          result = await workSessionStore.withLock(`mutation:${target}`, async () => {
            if (workSessionStore.readByAlias(target)) {
              throw new HttpError(409, "delivery_repository_session_exists", "This story already has a Work Session. Review that session before changing its repository.");
            }
            return update();
          });
        } else {
          result = await update();
        }

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.updated",
          outcome: "success",
          status: result.workItem?.status ?? "unknown",
        });

        return toWorkItemUpdateProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.updated",
          outcome: "failure",
          status: "update_failed",
        });

        throw error;
      }
    },

    async moveDeliveryWorkItem({
      callerId,
      correlationId,
      newParentWorkItemId,
      workItemId,
      workNote,
    }) {
      const recordId = parseWorkItemId(workItemId);
      const newParentRecordId = parseWorkItemId(newParentWorkItemId);
      if (!recordId || !newParentRecordId) {
        return null;
      }

      try {
        const result = await openProjectClient.moveDeliveryWorkItem({
          newParentRecordId,
          recordId,
          workNote,
          workNoteAuthor: callerId,
        });

        audit.emit({
          backend: {
            result: "moved",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.moved",
          new_parent_ref: `openproject://work_packages/${newParentRecordId}`,
          outcome: "success",
          previous_parent_ref: result.previousParentWorkItemRecordId
            ? `openproject://work_packages/${result.previousParentWorkItemRecordId}`
            : null,
          status: result.workItem?.status ?? "unknown",
        });

        return toWorkItemMoveProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.moved",
          new_parent_ref: `openproject://work_packages/${newParentRecordId}`,
          outcome: "failure",
          status: "move_failed",
        });

        throw error;
      }
    },

    async manageDeliveryBlocker({
      action,
      blockerDecisionPath,
      blockerDiscoveredOn,
      blockerFollowUpOwner,
      blockerImpact,
      blockerJustification,
      blockerOwner,
      blockerReviewDate,
      blockerStatement,
      callerId,
      correlationId,
      resumeStatus,
      workItemId,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.manageDeliveryBlocker({
          action,
          blockerDecisionPath,
          blockerDiscoveredOn,
          blockerFollowUpOwner,
          blockerImpact,
          blockerJustification,
          blockerOwner,
          blockerReviewDate,
          blockerStatement,
          recordId,
          resumeStatus,
        });

        audit.emit({
          action_applied: result.actionApplied,
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.blocker_managed",
          outcome: "success",
          status: result.workItem?.status ?? "unknown",
        });

        return toWorkItemBlockerProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          action_applied: action,
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.blocker_managed",
          outcome: "failure",
          status: "blocker_update_failed",
        });

        throw error;
      }
    },

    async manageDeliveryDependency({
      action,
      callerId,
      clearDescription = false,
      clearLag = false,
      correlationId,
      dependsOnWorkItemId,
      description,
      lag,
      targetWorkItemId,
    }) {
      const recordId = parseWorkItemId(targetWorkItemId);
      const dependsOnRecordId = parseWorkItemId(dependsOnWorkItemId);
      if (!recordId || !dependsOnRecordId) {
        return null;
      }

      try {
        const result = await openProjectClient.manageDeliveryDependency({
          action,
          clearDescription,
          clearLag,
          dependsOnRecordId,
          description,
          lag,
          recordId,
        });

        audit.emit({
          action_applied: result.actionApplied,
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.dependency_managed",
          outcome: "success",
          relation_ref: result.relation?.id ? `openproject://relations/${result.relation.id}` : null,
          status: result.relation ? "dependency_managed" : "dependency_cleared",
        });

        return toWorkItemDependencyProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          action_applied: action,
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.dependency_managed",
          outcome: "failure",
          status: "dependency_update_failed",
        });

        throw error;
      }
    },

    async manageDeliveryParking({
      action,
      callerId,
      correlationId,
      parkDecision,
      parkReason,
      parkReviewDate,
      resumeStatus,
      retirementReason,
      workItemId,
      workNote,
    }) {
      const recordId = parseWorkItemId(workItemId);
      if (!recordId) {
        return null;
      }

      try {
        const result = await openProjectClient.manageDeliveryParking({
          action,
          parkDecision,
          parkReason,
          parkReviewDate,
          recordId,
          resumeStatus,
          retirementReason,
          workNote,
          workNoteAuthor: callerId,
        });

        audit.emit({
          backend: {
            result: "updated",
            system: "openproject",
            target_ref: result.workItemRecordRef,
          },
          caller: {
            id: callerId,
          },
          changed_fields: Object.keys(result.changesApplied ?? {}),
          correlation_id: correlationId,
          event_type: "delivery.work_item.parking_managed",
          outcome: "success",
          status: result.workItem?.status ?? "unknown",
        });

        return toWorkItemParkingProjection(result);
      } catch (error) {
        if (error instanceof OpenProjectError && error.errorClass === "not_found") {
          return null;
        }

        audit.emit({
          backend: {
            result: "failed",
            system: "openproject",
            target_ref: `openproject://work_packages/${recordId}`,
          },
          caller: {
            id: callerId,
          },
          correlation_id: correlationId,
          error_class:
            error instanceof OpenProjectError ? error.errorClass : "unexpected_error",
          event_type: "delivery.work_item.parking_managed",
          outcome: "failure",
          status: "parking_failed",
        });

        throw error;
      }
    },
  };
}
