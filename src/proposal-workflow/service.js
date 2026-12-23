import { sourceRevisionDigest } from "../console-source-authority.js";
import { isDeepStrictEqual } from "node:util";
import {createProposalOverview} from "./overview.js";
import { createProposalRegisterReader } from "./register.js";
import { parseIdeaId } from "../idea-model.js";
import { HttpError } from "../errors.js";
import { deliveryIngressId } from "../delivery-ingress/service.js";
import { canonicalDigest } from "../delivery-art/canonical-json.js";
import {
  assertProposalContract,
  assertProposalCommand,
  assertProposalCommandResult,
  assertProposalEvent,
  assertProposalHandoffApplication,
  assertProposalHandoffApplicationResult,
  assertProposalHistory,
  assertProposalProjection,
  assertProposalRepositoryResolution,
  assertProposalStorageState,
} from "./contracts.js";
import { decodeProposalEvent, encodeProposalEvent } from "./event-codec.js";
import {
  applyProposalHandoffApplicationFailureToState,
  applyProposalHandoffApplicationToState,
  applyProposalCommandToState,
  parseProposalRecordVersion,
  parseProposalState,
  proposalCommandReceiptRef,
  proposalEventId,
  proposalEventType,
  proposalHandoffApplicationEventId,
  proposalHandoffApplicationFailureReceiptRef,
  proposalHandoffApplicationReceiptRef,
  proposalRecordVersion,
  proposalStatusAfterCommand,
} from "./state.js";

const MAX_ACTIVITY_PAGES = 20;
const ACTIVITY_PAGE_SIZE = 100;

function timestampAfter(previousTimestamp) {
  const previous = Date.parse(previousTimestamp ?? "");
  const now = Date.now();
  return new Date(
    Number.isFinite(previous) ? Math.max(now, previous + 1) : now,
  ).toISOString();
}

function boundedObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) =>
      ["string", "number", "boolean"].includes(typeof entry)),
  );
}

function sourceIngress(surface) {
  const normalized = String(surface ?? "").toLowerCase();
  if (normalized.includes("console")) {
    return "console";
  }
  if (normalized === "api" || normalized.includes("webhook")) {
    return "api";
  }
  if (
    normalized.includes("telegram") ||
    normalized.includes("agent") ||
    normalized.includes("openclaw")
  ) {
    return "agent";
  }
  return "system";
}

function parseHistoryCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === "") {
    return { page: 1 };
  }
  const match = /^activity-page:([1-9][0-9]*)(?::([a-f0-9]{64}))?$/.exec(cursor);
  if (!match || !Number.isSafeInteger(Number(match[1])) || (match[2] && match[1] === "1")) {
    throw new HttpError(
      400,
      "proposal_history_cursor_invalid",
      "Proposal history cursor is invalid.",
    );
  }
  return { page: Number(match[1]), revision: match[2] };
}

function commandSummary(command) {
  if (command.command.type === "triage") {
    return command.command.summary.slice(0, 1000);
  }
  return command.command.notes.slice(0, 1000);
}

function buildEvent({ command, occurredAt, recordVersion, receiptRef }) {
  return assertProposalEvent({
    schema_version: 1,
    event_id: proposalEventId(command.proposal_id, command.command_id),
    proposal_id: command.proposal_id,
    record_version: recordVersion,
    event_type: proposalEventType(command),
    status_before: command.source.status,
    status_after: proposalStatusAfterCommand(command),
    actor: {
      kind: "operator",
      id: command.operator.id,
    },
    command_id: command.command_id,
    receipt_refs: [receiptRef],
    ...(command.command.type === "disposition" ? { decision: structuredClone(command.command) } : {}),
    summary: commandSummary(command),
    occurred_at: occurredAt,
  });
}

function commandMutationFields(command) {
  if (command.command.type === "triage") {
    return {
      decisionNotes: null,
      status: "triaged",
      triageSummary: command.command.summary,
    };
  }
  if (command.command.type === "disposition") {
    return {
      decisionNotes: command.command.notes,
      status: command.command.outcome,
      triageSummary: null,
    };
  }
  return {
    decisionNotes: null,
    status: "accepted",
    triageSummary: null,
  };
}

function assertProposalCommandRoute(command, recordedRoute) {
  const { route, type } = command;
  if (route?.target === "prototype" && route.source_custody.repository_mode === "not-required") {
    throw new HttpError(
      400,
      "proposal_prototype_source_home_required",
      "Choose Prototype Studio or another repository for this prototype's source.",
    );
  }
  if (type === "handoff" && !isDeepStrictEqual(route, recordedRoute)) {
    throw new HttpError(
      409,
      "proposal_handoff_route_changed",
      "Handoff must use the recorded route. Refresh the proposal and review the current decision.",
    );
  }
}

function assertCommandBinding({ callerId, command, proposalId }) {
  if (command.proposal_id !== proposalId) {
    throw new HttpError(
      409,
      "proposal_command_target_mismatch",
      "Proposal command target does not match the requested Proposal.",
    );
  }
  if (command.operator.id !== callerId) {
    throw new HttpError(
      403,
      "proposal_operator_binding_mismatch",
      "Proposal command operator must match the authenticated caller.",
    );
  }
}

function assertSourcePrecondition({ command, record }) {
  const currentVersion = proposalRecordVersion(record.lockVersion);
  if (
    command.source.record_ref !== record.recordRef ||
    command.source.record_version !== currentVersion ||
    parseProposalRecordVersion(command.source.record_version) !== record.lockVersion ||
    command.source.status !== record.status
  ) {
    throw new HttpError(
      409,
      "proposal_version_stale",
      "Proposal source state changed; refresh before submitting the command.",
      {
        current_record_ref: record.recordRef,
        current_record_version: currentVersion,
        current_status: record.status,
      },
    );
  }
}

function assertHandoffApplicationBinding({ application, callerId, proposalId }) {
  if (application.proposal_id !== proposalId) {
    throw new HttpError(
      409,
      "proposal_handoff_target_mismatch",
      "Proposal handoff application target does not match the requested Proposal.",
    );
  }
  if (application.operator.id !== callerId) {
    throw new HttpError(
      403,
      "proposal_handoff_operator_binding_mismatch",
      "Proposal handoff application operator must match the authenticated caller.",
    );
  }
}

function assertHandoffSourcePrecondition({ application, record, state }) {
  const currentVersion = proposalRecordVersion(record.lockVersion);
  const sourceVersion = parseProposalRecordVersion(application.source.record_version);
  const recoveryFromTargetBacklink = Boolean(record.deliveryRef) &&
    Number.isInteger(sourceVersion) &&
    sourceVersion <= record.lockVersion;
  if (
    application.source.record_ref !== record.recordRef ||
    application.source.status !== record.status ||
    application.source.handoff_packet_ref !== state.handoff.packet_ref ||
    (application.source.record_version !== currentVersion && !recoveryFromTargetBacklink)
  ) {
    throw new HttpError(
      409,
      "proposal_version_stale",
      "Proposal source state changed; refresh before applying the handoff.",
      {
        current_handoff_packet_ref: state.handoff.packet_ref,
        current_record_ref: record.recordRef,
        current_record_version: currentVersion,
        current_status: record.status,
      },
    );
  }
}

function assertHandoffReady({ application, failureReceiptRef, record, state }) {
  if (record.status !== "accepted") {
    throw new HttpError(
      409,
      "proposal_handoff_status_invalid",
      `Proposal ${application.proposal_id} is currently ${record.status} and cannot apply a handoff.`,
    );
  }
  if (state.route?.target !== "delivery") {
    throw new HttpError(
      409,
      "proposal_handoff_route_invalid",
      "Only a Proposal explicitly routed to Delivery can use this target-application operation.",
    );
  }
  const retryingRecordedTargetFailure =
    state.handoff.state === "blocked" &&
    state.receipt_refs.includes(failureReceiptRef);
  if (
    (state.handoff.state !== "ready" && !retryingRecordedTargetFailure) ||
    !state.handoff.packet_ref
  ) {
    throw new HttpError(
      409,
      "proposal_handoff_not_ready",
      "Proposal handoff must be prepared before it can be applied.",
    );
  }
  const gateState = state.route.source_custody.repository_gate_state;
  if (!new Set(["resolved", "not-required"]).has(gateState)) {
    throw new HttpError(
      409,
      "proposal_repository_gate_unresolved",
      "Repository custody must be resolved or explicitly not required before Delivery application.",
    );
  }
}

function targetOwnerRepo(state) {
  const custody = state.route?.source_custody;
  if (!custody || custody.repository_mode === "not-required") {
    return null;
  }
  return custody.owner?.replace(/^repo:/, "") || null;
}

function deliveryIngressEnvelope({ application, record, receiptRef, state }) {
  return {
    schema_version: 1,
    ingress_id: deliveryIngressId({
      packetRef: application.source.handoff_packet_ref,
      sourceKind: "proposal",
      sourceRecordRef: application.source.record_ref,
    }),
    application_id: application.application_id,
    authority: {
      record_system: "openproject",
      record_project: "workspace-delivery-art",
      mutation_adapter: "operator-orchestration-service",
    },
    source: {
      kind: "proposal",
      record_ref: application.source.record_ref,
      record_version: application.source.record_version,
      status: application.source.status,
      packet_ref: application.source.handoff_packet_ref,
      packet_digest: null,
      custody: state.route.source_custody,
    },
    operator: application.operator,
    target: {
      record_type: "delivery-epic",
      owner_repo: targetOwnerRepo(state),
      target_pi: null,
    },
    evidence: {
      source_kind: "proposal",
      proposal_id: application.proposal_id,
      title: record.title,
      body: record.body,
      triage_summary: record.triageSummary,
      decision_notes: record.operatorDecisionNotes,
    },
    receipt_ref: receiptRef,
  };
}

function isDeliveryIngressPreconditionError(error) {
  return error instanceof HttpError && new Set([
    "delivery_ingress_contract_invalid",
    "delivery_ingress_identity_mismatch",
    "delivery_ingress_source_context_mismatch",
    "delivery_ingress_source_not_implemented",
  ]).has(error.code);
}

function resultReceipt({ event, projection, receiptRef }) {
  return {
    receipt_ref: receiptRef,
    owner: "operator-orchestration-service",
    record_ref: projection.record_ref,
    record_version: event.record_version,
    recorded_at: event.occurred_at,
  };
}

function acceptedRecordVersion(command) {
  return proposalRecordVersion(
    parseProposalRecordVersion(command.source.record_version) + 1,
  );
}

function buildHandoffApplicationEvent({
  application,
  occurredAt,
  receiptRef,
  recordVersion,
  target = "delivery",
}) {
  return assertProposalEvent({
    schema_version: 1,
    event_id: proposalHandoffApplicationEventId(
      application.proposal_id,
      application.application_id,
    ),
    proposal_id: application.proposal_id,
    record_version: recordVersion,
    event_type: "handoff-applied",
    status_before: "accepted",
    status_after: "accepted",
    actor: {
      kind: "operator",
      id: application.operator.id,
    },
    command_id: application.application_id,
    receipt_refs: [receiptRef],
    summary: target === "prototype"
      ? "Applied the prepared Proposal handoff to Prototype Studio."
      : "Applied the prepared Proposal handoff to Delivery.",
    occurred_at: occurredAt,
  });
}

function buildHandoffApplicationFailureEvent({
  application,
  failedAt,
  failureReceiptRef,
  recordVersion,
}) {
  return assertProposalEvent({
    schema_version: 1,
    event_id: proposalHandoffApplicationEventId(
      application.proposal_id,
      application.application_id,
      "failed",
    ),
    proposal_id: application.proposal_id,
    record_version: recordVersion,
    event_type: "target-application-failed",
    status_before: "accepted",
    status_after: "accepted",
    actor: {
      kind: "operator",
      id: application.operator.id,
    },
    command_id: application.application_id,
    receipt_refs: [failureReceiptRef],
    summary: "Delivery target application failed and requires an explicit retry.",
    occurred_at: failedAt,
  });
}

function handoffApplicationResult({
  application,
  event,
  events,
  projection,
  receiptRef,
  replayed,
}) {
  return assertProposalHandoffApplicationResult({
    schema_version: 1,
    application_id: application.application_id,
    replayed,
    receipt: {
      receipt_ref: receiptRef,
      owner: "operator-orchestration-service",
      source_record_ref: projection.record_ref,
      source_record_version: projection.record_version,
      target_record_ref: projection.handoff.target_record_ref,
      target_record_system: "openproject",
      recorded_at: event.occurred_at,
    },
    projection,
    event,
    history: assertProposalHistory({
      schema_version: 1,
      proposal_id: application.proposal_id,
      record_version: projection.record_version,
      events: events.slice(-100),
      next_cursor: null,
    }),
  });
}

export function createProposalWorkflowService({
  audit,
  deliveryIngressService,
  openProjectClient,
  readRepositoryCustody,
  requireRepositoryReady,
  overview = {},
}) {
  let automationUserRefPromise = null;
  // Limit sharing to overlapping reads by the same authenticated caller.
  // A settled value is never kept for a subsequent refresh.
  const registerReads = new Map();
  const overviewReader=createProposalOverview({...overview,source:openProjectClient,project:projectionForRegister});
  const readRegister = createProposalRegisterReader({
    openProjectClient, projectRecord: projectionForRegister,
    ingressOf: record => sourceIngress(record.source?.surface),
  });

  async function verifyRepositoryForUse({callerId, correlationId, ownerRepo, target}) {
    const name = typeof ownerRepo === "string" ? ownerRepo.replace(/^repo:/, "") : "";
    if (!/^[a-z0-9][a-z0-9._-]{0,185}$/.test(name)) throw new HttpError(409, "proposal_repository_onboarding_required", "Select an onboarded repository before using it for project work.");
    if (typeof requireRepositoryReady !== "function") throw new HttpError(503, "proposal_repository_readiness_unavailable", "Current repository readiness is unavailable. Project use stays blocked.");
    try { await requireRepositoryReady({callerId, correlationId, repoName: name, target}); }
    catch (error) {
      if (error instanceof HttpError && error.code === "proposal_repository_route_unavailable") throw error;
      if (error?.code === "repository_not_admitted" && error.statusCode === 409) {
        throw new HttpError(409, "proposal_repository_onboarding_required", "Complete repository onboarding in Workspace Registry before using this repository.");
      }
      throw new HttpError(503, "proposal_repository_readiness_unavailable", "Current repository readiness could not be verified. Try the check again before confirming.");
    }
  }

  async function verifyRouteRepository({callerId, correlationId, route}) {
    const custody = route?.source_custody;
    if (!custody || custody.repository_mode === "not-required") return;
    if (custody.repository_gate_state !== "resolved") return;
    await verifyRepositoryForUse({callerId, correlationId, ownerRepo: custody.owner, target: route.target});
  }

  async function readVerifiedCustody({ requestId, receipt, requestRef }) {
    if (!readRepositoryCustody) {
      throw new HttpError(503, "proposal_repository_custody_unavailable", "Repository custody evidence is unavailable.");
    }
    const custody = await readRepositoryCustody(requestId);
    if (custody.status !== "succeeded" || custody.receipt?.outcome !== "succeeded" ||
        custody.request.request_id !== requestId || custody.receipt_ref?.uri !== receipt?.uri ||
        custody.receipt_ref?.digest !== receipt?.digest || !custody.provider_readback?.repository_identity) {
      throw new HttpError(409, "proposal_repository_custody_not_proven", "Resolution requires the exact successful Repository custody receipt and provider readback.");
    }
    if (requestRef && (!["provision-new", "link-existing"].includes(custody.request.action) ||
        custody.request.correlation?.correlation_id !== requestRef)) {
      throw new HttpError(409, "proposal_repository_creation_not_bound",
        "Create or explicitly attach the repository from this request. An unrelated custody receipt cannot fulfil it.");
    }
    return custody;
  }

  function requirePendingRepositoryGate(state) {
    if (state.route?.source_custody.classification !== "new-repo-required" ||
        state.route.source_custody.repository_gate_state !== "pending" ||
        !["not-requested", "blocked"].includes(state.handoff.state)) {
      throw new HttpError(409, "proposal_repository_gate_not_pending", "Only an accepted pending repository gate may be resolved.");
    }
  }

  async function checkRepositoryReadiness({ callerId, correlationId, proposalId, input }) {
    if (!input || Array.isArray(input) || Object.keys(input).sort().join(",") !== "custody_receipt_ref,custody_request_id,source" ||
        !/^repository-custody-request:[A-Za-z0-9._:-]+$/.test(input.custody_request_id ?? "") ||
        !input.custody_receipt_ref || !input.source || input.source.status !== "accepted") {
      throw new HttpError(400, "proposal_repository_readiness_input_invalid", "Select the exact Proposal version and repository result.");
    }
    const { record } = await getRecordAndEvents(proposalId);
    assertSourcePrecondition({ command: input, record });
    const state = parseProposalState(record.workflowState, record.updatedAt);
    requirePendingRepositoryGate(state);
    const custody = await readVerifiedCustody({
      requestId: input.custody_request_id, receipt: input.custody_receipt_ref, requestRef: `repo-request://proposal/${proposalId}`,
    });
    await verifyRepositoryForUse({ callerId, correlationId, ownerRepo: custody.request.requested_custody.workspace_owner_ref, target: state.route.target });
    return { schema_version: 1, proposal_id: proposalId, record_version: input.source.record_version,
      custody_request_id: input.custody_request_id, custody_receipt_ref: custody.receipt_ref, ready: true };
  }

  async function automationUserRef() {
    automationUserRefPromise ??=
      openProjectClient.getProposalAutomationUserRef();
    return automationUserRefPromise;
  }

  async function parseActivityEvent(activity) {
    const currentUserRef = await automationUserRef();
    if (!currentUserRef || activity.userRef !== currentUserRef) {
      return null;
    }
    const event = decodeProposalEvent(activity.comment);
    if (!event) {
      return null;
    }
    try {
      return assertProposalEvent(event);
    } catch (error) {
      throw new HttpError(
        502,
        "proposal_event_invalid",
        "An OOS-authored Proposal event does not satisfy the event contract.",
        error.details,
      );
    }
  }

  async function readEventPage({ page, recordId }) {
    const activityPage = await openProjectClient.listProposalActivities({
      offset: page,
      pageSize: ACTIVITY_PAGE_SIZE,
      recordId,
    });
    const events = (
      await Promise.all(activityPage.items.map(parseActivityEvent))
    ).filter(Boolean).sort((left, right) =>
      left.occurred_at.localeCompare(right.occurred_at) ||
      left.event_id.localeCompare(right.event_id));
    const hasMore = page * activityPage.pageSize < activityPage.total;
    return {
      events,
      unpaged: activityPage.collectionMode === "unpaged" || activityPage.items.length > ACTIVITY_PAGE_SIZE,
      nextPage: hasMore ? page + 1 : null,
    };
  }

  async function readAllEvents(recordId, firstPage) {
    const events = [];
    let page = 1;
    for (let index = 0; index < MAX_ACTIVITY_PAGES && page !== null; index += 1) {
      const result = await readEventPage({ page, recordId });
      if (page === 1) firstPage?.(result);
      events.push(...result.events);
      page = result.nextPage;
    }
    if (page !== null) {
      throw new HttpError(
        502,
        "proposal_history_limit_exceeded",
        "Proposal history exceeds the bounded OOS scan limit.",
      );
    }
    const ids = new Set();
    for (const event of events) {
      if (event.proposal_id !== "idea-" + recordId || ids.has(event.event_id)) {
        throw new HttpError(502, "proposal_event_invalid", "The activity returned conflicting Proposal events.");
      }
      ids.add(event.event_id);
    }
    return events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.event_id.localeCompare(b.event_id));
  }

  function projectionFromRecord(record, events = [], state = parseProposalState(record.workflowState, record.updatedAt ?? new Date().toISOString())) {
    const historyObserved = events !== null;
    events ??= [];
    if (!Number.isInteger(record.lockVersion)) {
      throw new HttpError(
        502,
        "proposal_record_version_missing",
        "Canonical Proposal record does not expose a lock version.",
      );
    }
    const lastEvent = events.at(-1) ?? null;
    const repositoryResolution = [
      ...(state.repository_resolution ? [state.repository_resolution] : []),
      ...events.slice().reverse().filter((event) => event.event_type === "repository-gate-resolved").map((event) => event.repository_resolution),
    ].find((resolution) => {
      return resolution &&
        (state.repository_resolution?.receipt_ref === resolution.receipt_ref || state.receipt_refs.includes(resolution.receipt_ref)) &&
        state.route?.source_custody.repository_gate_state === "resolved" &&
        state.route.source_custody.owner === resolution.resolved_owner &&
        state.route.source_custody.source_ref === resolution.resolved_repo_ref;
    });
    return assertProposalProjection({
      ...(repositoryResolution && historyObserved ? { repository_resolution: repositoryResolution } : {}),
      ...(repositoryResolution && historyObserved ? { repository_resolution_history_pending: !events.some((event) => event.repository_resolution?.receipt_ref === repositoryResolution.receipt_ref) } : {}),
      schema_version: 1,
      proposal_id: record.ideaId,
      record_ref: record.recordRef,
      record_system: "openproject",
      record_project: "workspace-proposals",
      record_version: proposalRecordVersion(record.lockVersion),
      projection_state: "current",
      status: record.status,
      title: record.title,
      body: record.body,
      triage_summary: record.triageSummary,
      decision_notes: record.operatorDecisionNotes,
      route: state.route,
      delivery_ref: record.deliveryRef ?? null,
      handoff: state.handoff,
      source: {
        ingress: sourceIngress(record.source?.surface),
        surface: record.source?.surface || "unknown",
        context_ref: boundedObject(record.source?.context_ref),
        native_ref: boundedObject(record.source?.native_ref),
      },
      last_event_ref: lastEvent?.event_id ?? null,
      updated_at: record.updatedAt ?? state.updated_at,
    });
  }

  async function projectionForRegister(record, { summary = false } = {}) {
    const state = parseProposalState(record.workflowState, record.updatedAt ?? new Date().toISOString());
    // The confirmation journal can change count membership only for an
    // accepted, unapplied route without a Delivery link. Rows still verify it.
    if (summary && (record.status !== "accepted" || record.deliveryRef || state.handoff.state === "applied")) {
      return projectionFromRecord(record, null, state);
    }
    const resolution = state.repository_resolution;
    const gate = state.route?.source_custody;
    if (!resolution || gate?.repository_gate_state !== "resolved" ||
        gate.owner !== resolution.resolved_owner || gate.source_ref !== resolution.resolved_repo_ref) {
      return projectionFromRecord(record, null, state);
    }
    // The source can commit before the journal entry is recorded. Find the
    // exact receipt without sending the activity or fetching it for other rows.
    let page = 1;
    const recordId = Number(record.ideaId.slice(5));
    for (let index = 0; index < MAX_ACTIVITY_PAGES && page !== null; index += 1) {
      const result = await readEventPage({ page, recordId });
      const event = result.events.find(item => item.event_type === "repository-gate-resolved" &&
        item.proposal_id === record.ideaId && item.repository_resolution?.receipt_ref === resolution.receipt_ref);
      if (event) return { ...projectionFromRecord(record, [event], state), last_event_ref: null };
      page = result.nextPage;
    }
    if (page !== null) {
      throw new HttpError(502, "proposal_history_limit_exceeded", "Proposal confirmation history exceeds the bounded OOS scan limit.");
    }
    return projectionFromRecord(record, [], state);
  }

  async function getRecordAndEvents(proposalId, firstPage) {
    const recordId = parseIdeaId(proposalId);
    const record = await openProjectClient.getIdea(recordId);
    if (!record) throw new HttpError(404, "proposal_not_found", "Proposal was not found.");
    const events = await readAllEvents(recordId, firstPage);
    return { events, record, recordId };
  }

  function appliedEvent(events, proposalId, receiptRef, packetRef) {
    if (!receiptRef || !packetRef) return null;
    const matches = events.filter(event => event.event_type === "handoff-applied" &&
      event.proposal_id === proposalId && event.receipt_refs.includes(receiptRef));
    const [event] = matches;
    if (matches.length !== 1 || event.actor.kind !== "operator" ||
        proposalHandoffApplicationReceiptRef(proposalId, event.command_id, packetRef) !== receiptRef) return null;
    return event;
  }

  async function readProjection({ callerId, correlationId, proposalId }) {
    const { events, record } = await getRecordAndEvents(proposalId);
    const projection = projectionFromRecord(record, events);
    audit?.emit({
      caller: { id: callerId },
      correlation_id: correlationId,
      event_type: "proposal.projection.read",
      proposal_id: proposalId,
      record_version: projection.record_version,
      status: "succeeded",
    });
    return { projection, events };
  }

  async function getProjection(request) {
    return (await readProjection(request)).projection;
  }

  // A continuation names the exact immutable history the caller opened.
  // Never use this copy for fresh reads, decisions, replay or permission checks.
  let opened = null;
  let expiry;
  // Numeric continuations from existing clients address a provider page,
  // including a page with no visible events after author filtering.
  function nativeHistory(record, native, page) {
    if (native.unpaged) return historyPage(record, native.events, null, page, false);
    return assertProposalHistory({
      schema_version: 1, proposal_id: record.ideaId, record_version: proposalRecordVersion(record.lockVersion),
      events: native.events, next_cursor: native.nextPage ? "activity-page:" + native.nextPage : null,
    });
  }
  function historyChanged() {
    return new HttpError(409, "proposal_history_changed", "History changed. Reload the proposal to see the latest events.");
  }
  function historyPage(record, events, callerId, page, bound, expected) {
    const start = (page - 1) * ACTIVITY_PAGE_SIZE;
    if (page > 1 && start >= events.length) throw historyChanged();
    const end = start + ACTIVITY_PAGE_SIZE;
    const more = end < events.length;
    const scope = [callerId, record.ideaId, record.lockVersion];
    const revision = opened?.events === events ? opened.revision
      : (expected || (bound && more)) ? sourceRevisionDigest([...scope, events]).slice(7) : null;
    if (expected && revision !== expected) throw historyChanged();
    if (revision && more && callerId && opened?.events !== events &&
        Buffer.byteLength(JSON.stringify(events)) <= 2_097_152) {
      opened = { revision, scope, events, until: performance.now() + 60_000 };
      clearTimeout(expiry);
      expiry = setTimeout(() => { opened = null; }, 60_000);
      expiry.unref();
    }
    return assertProposalHistory({
      schema_version: 1, proposal_id: record.ideaId,
      record_version: proposalRecordVersion(record.lockVersion),
      events: events.slice(start, end),
      next_cursor: more ? "activity-page:" + (page + 1) + (revision ? ":" + revision : "") : null,
    });
  }

  async function getHistory({ callerId, correlationId, cursor, proposalId, snapshotPages = false }) {
    const { page, revision } = parseHistoryCursor(cursor);
    const recordId = parseIdeaId(proposalId);
    const record = await openProjectClient.getIdea(recordId);
    if (!record) throw new HttpError(404, "proposal_not_found", "Proposal was not found.");
    const reusable = revision && opened?.revision === revision && opened.until > performance.now()
      && isDeepStrictEqual(opened.scope, [callerId, proposalId, record.lockVersion]);
    const history = revision || (snapshotPages && !cursor)
      ? historyPage(record, reusable ? opened.events : await readAllEvents(recordId), callerId, page, true, revision)
      : nativeHistory(record, await readEventPage({ page, recordId }), page);
    audit?.emit({
      caller: { id: callerId },
      correlation_id: correlationId,
      event_count: history.events.length,
      event_type: "proposal.history.read",
      proposal_id: proposalId,
      status: "succeeded",
    });
    return history;
  }

  // Both the projection and first page come from a fresh activity read.
  async function getSnapshot({ callerId, correlationId, proposalId, snapshotPages = false }) {
    let first;
    const { events, record } = await getRecordAndEvents(proposalId, page => { first = page; });
    const projection = projectionFromRecord(record, events);
    const history = snapshotPages ? historyPage(record, events, callerId, 1, true) : nativeHistory(record, first, 1);
    audit?.emit({ caller: { id: callerId }, correlation_id: correlationId,
      event_type: "proposal.projection.read", proposal_id: proposalId,
      record_version: projection.record_version, status: "succeeded" });
    audit?.emit({ caller: { id: callerId }, correlation_id: correlationId,
      event_type: "proposal.history.read", proposal_id: proposalId,
      event_count: history.events.length, status: "succeeded" });
    return { schema_version: 1, workflow_id: "proposal-read-snapshot", created_at: record.createdAt ?? null, projection, history };
  }

  async function getEvent({ callerId, correlationId, eventId, proposalId }) {
    const recordId = parseIdeaId(proposalId);
    const record = await openProjectClient.getIdea(recordId);
    if (!record) throw new HttpError(404, "proposal_not_found", "Proposal was not found.");
    const events = await readAllEvents(recordId);
    const event = events.find((entry) => entry.event_id === eventId);
    if (!event) {
      throw new HttpError(
        404,
        "proposal_event_not_found",
        "Proposal event was not found.",
      );
    }
    audit?.emit({
      caller: { id: callerId },
      correlation_id: correlationId,
      event_id: eventId,
      event_type: "proposal.event.read",
      proposal_id: proposalId,
      status: "succeeded",
    });
    return event;
  }

  async function applyCommand({ callerId, command, correlationId, proposalId }) {
    assertProposalCommand(command);
    assertCommandBinding({ callerId, command, proposalId });
    const recordId = parseIdeaId(proposalId);
    let record = await openProjectClient.getIdea(recordId);
    const currentState = parseProposalState(
      record.workflowState,
      record.updatedAt ?? new Date().toISOString(),
    );
    const receiptRef = proposalCommandReceiptRef(proposalId, command);
    const existingEvents = await readAllEvents(recordId);
    const existingEvent = existingEvents.find(
      (event) => event.command_id === command.command_id,
    );

    if (existingEvent) {
      if (!existingEvent.receipt_refs.includes(receiptRef)) {
        throw new HttpError(
          409,
          "proposal_command_id_conflict",
          "Proposal command id was already used for a different command payload.",
        );
      }
      const projection = projectionFromRecord(record, existingEvents);
      const history = assertProposalHistory({
        schema_version: 1,
        proposal_id: proposalId,
        record_version: projection.record_version,
        events: existingEvents.slice(-100),
        next_cursor: null,
      });
      return assertProposalCommandResult({
        schema_version: 1,
        command_id: command.command_id,
        replayed: true,
        receipt: resultReceipt({
          event: existingEvent,
          projection,
          receiptRef,
        }),
        projection,
        event: existingEvent,
        history,
      });
    }

    let replayed = false;
    let event;
    if (currentState.last_accepted_command?.command_id === command.command_id) {
      if (!currentState.receipt_refs.includes(receiptRef)) {
        throw new HttpError(
          409,
          "proposal_command_id_conflict",
          "Proposal command id was already used for a different command payload.",
        );
      }
      replayed = true;
      event = buildEvent({
        command,
        occurredAt: currentState.last_accepted_command.accepted_at,
        receiptRef,
        recordVersion: acceptedRecordVersion(command),
      });
    } else {
      assertSourcePrecondition({ command, record });
      assertProposalCommandRoute(command.command, currentState.route);
      const acceptedAt = new Date().toISOString();
      const workflowState = applyProposalCommandToState({
        acceptedAt,
        command,
        currentState,
        receiptRef,
      });
      if (["disposition", "handoff"].includes(command.command.type)) await verifyRouteRepository({callerId, correlationId, route: workflowState.route});
      const mutation = commandMutationFields(command);
      record = await openProjectClient.applyProposalWorkflowMutation({
        currentRecord: record,
        decisionNotes: mutation.decisionNotes,
        expectedLockVersion: record.lockVersion,
        recordId,
        status: mutation.status,
        triageSummary: mutation.triageSummary,
        workflowState,
      });
      if (proposalRecordVersion(record.lockVersion) !== acceptedRecordVersion(command)) {
        throw new HttpError(
          502,
          "proposal_record_version_unexpected",
          "Canonical Proposal mutation returned an unexpected record version.",
        );
      }
      event = buildEvent({
        command,
        occurredAt: acceptedAt,
        receiptRef,
        recordVersion: proposalRecordVersion(record.lockVersion),
      });
    }

    await openProjectClient.addProposalEvent({
      raw: encodeProposalEvent(event),
      recordId,
    });
    const finalEvents = [...existingEvents, event].sort((left, right) =>
      left.occurred_at.localeCompare(right.occurred_at) ||
      left.event_id.localeCompare(right.event_id));
    const projection = projectionFromRecord(record, finalEvents);
    const history = assertProposalHistory({
      schema_version: 1,
      proposal_id: proposalId,
      record_version: projection.record_version,
      events: finalEvents.slice(-100),
      next_cursor: null,
    });
    const result = assertProposalCommandResult({
      schema_version: 1,
      command_id: command.command_id,
      replayed,
      receipt: resultReceipt({ event, projection, receiptRef }),
      projection,
      event,
      history,
    });
    audit?.emit({
      caller: { id: callerId },
      command_id: command.command_id,
      command_type: command.command.type,
      correlation_id: correlationId,
      event_type: "proposal.command.acknowledged",
      proposal_id: proposalId,
      receipt_ref: receiptRef,
      replayed,
      status: "succeeded",
    });
    return result;
  }

  async function resolveRepositoryGate({ callerId, resolution, correlationId, proposalId }) {
    assertProposalRepositoryResolution(resolution);
    assertCommandBinding({ callerId, command: resolution, proposalId });
    if (resolution.repository_request_ref !== `repo-request://proposal/${proposalId}`) {
      throw new HttpError(409, "proposal_repository_request_mismatch", "Repository request does not belong to this Proposal.");
    }
    const { events, record: initialRecord, recordId } = await getRecordAndEvents(proposalId);
    let record = initialRecord;
    const state = parseProposalState(record.workflowState, record.updatedAt);
    const receiptRef = `repository-resolution:${proposalId}:${canonicalDigest(resolution).slice(7)}`;
    let event = events.find((entry) => entry.command_id === resolution.resolution_id);
    if (event && (event.event_type !== "repository-gate-resolved" || !event.receipt_refs.includes(receiptRef))) {
      throw new HttpError(409, "proposal_command_id_conflict", "Resolution id was already used for different content.");
    }
    const sourceCommitted = state.repository_resolution?.receipt_ref === receiptRef;
    const replayed = Boolean(event || sourceCommitted || state.receipt_refs.includes(receiptRef));
    if (!event) {
      if (sourceCommitted || state.receipt_refs.includes(receiptRef)) {
        if (state.repository_resolution?.receipt_ref !== receiptRef) {
          throw new HttpError(409, "proposal_repository_resolution_recovery_conflict", "Refresh canonical history before resolving an interrupted repository acknowledgement.");
        }
      } else {
        assertSourcePrecondition({ command: resolution, record });
        requirePendingRepositoryGate(state);
      }
      const custody = await readVerifiedCustody({
        requestId: resolution.custody_request_id, receipt: resolution.custody_receipt_ref,
        requestRef: replayed ? null : resolution.repository_request_ref,
      });
      const owner = custody.request.requested_custody.workspace_owner_ref;
      if (!replayed) await verifyRepositoryForUse({callerId, correlationId, ownerRepo: owner, target: state.route.target});
      const repoRef = custody.provider_readback.canonical_url;
      const recordedAt = replayed ? state.repository_resolution.recorded_at : timestampAfter(state.updated_at);
      event = assertProposalEvent({
        schema_version: 1, event_id: proposalEventId(proposalId, resolution.resolution_id),
        proposal_id: proposalId, record_version: proposalRecordVersion(parseProposalRecordVersion(resolution.source.record_version) + 1),
        event_type: "repository-gate-resolved", status_before: "accepted", status_after: "accepted",
        actor: { kind: "operator", id: callerId }, command_id: resolution.resolution_id,
        receipt_refs: [receiptRef, resolution.custody_receipt_ref.uri], summary: resolution.notes,
        occurred_at: recordedAt,
        repository_resolution: {
          resolution_id: resolution.resolution_id, custody_request_id: resolution.custody_request_id,
          receipt_ref: receiptRef, proposal_id: proposalId, source_version: resolution.source.record_version,
          repository_request_ref: resolution.repository_request_ref, resolved_owner: owner,
          resolved_repo_ref: repoRef, notes: resolution.notes, recorded_at: recordedAt,
          custody_receipt_ref: resolution.custody_receipt_ref,
        },
      });
      if (!replayed) {
        const nextState = structuredClone(state);
        nextState.route.source_custody = { ...nextState.route.source_custody,
          repository_gate_state: "resolved", owner, source_ref: repoRef, rationale: resolution.notes };
        nextState.receipt_refs = [...nextState.receipt_refs, receiptRef].slice(-8);
        nextState.repository_resolution = event.repository_resolution;
        nextState.updated_at = recordedAt;
        record = await openProjectClient.applyProposalWorkflowMutation({
          currentRecord: record, decisionNotes: null, expectedLockVersion: record.lockVersion,
          recordId, status: "accepted", triageSummary: null, workflowState: assertProposalStorageState(nextState),
        });
        if (record.lockVersion !== parseProposalRecordVersion(resolution.source.record_version) + 1) {
          throw new HttpError(502, "proposal_record_version_unexpected", "Repository acknowledgement returned an unexpected source version.");
        }
      } else if (state.route?.source_custody.owner !== owner || state.route.source_custody.source_ref !== repoRef) {
        throw new HttpError(409, "proposal_repository_resolution_recovery_conflict", "Canonical resolved custody differs from the retained Repository receipt.");
      }
      await openProjectClient.addProposalEvent({ raw: encodeProposalEvent(event), recordId });
      events.push(event);
    }
    events.sort((left, right) => left.occurred_at.localeCompare(right.occurred_at) || left.event_id.localeCompare(right.event_id));
    const projection = projectionFromRecord(record, events);
    audit?.emit({ caller: { id: callerId }, correlation_id: correlationId,
      event_type: "proposal.repository-gate.resolved", proposal_id: proposalId,
      receipt_ref: receiptRef, replayed, status: "succeeded" });
    return assertProposalCommandResult({ schema_version: 1, command_id: resolution.resolution_id,
      replayed, receipt: resultReceipt({ event, projection, receiptRef }), projection, event,
      history: assertProposalHistory({ schema_version: 1, proposal_id: proposalId,
        record_version: projection.record_version, events: events.slice(-100), next_cursor: null }) });
  }

  async function describeHandoff({application,proposalId,callerId,correlationId}) {
    assertProposalHandoffApplication(application);
    assertHandoffApplicationBinding({application,callerId,proposalId});
    const record = await openProjectClient.getIdea(parseIdeaId(proposalId));
    if (!record || record.ideaId !== proposalId || record.deliveryRef ||
        application.source.record_version !== proposalRecordVersion(record.lockVersion)) {
      throw new HttpError(409,"proposal_version_stale","Check the current proposal and any linked Epic before sending.");
    }
    const state = parseProposalState(record.workflowState, record.updatedAt);
    const failureReceiptRef = proposalHandoffApplicationFailureReceiptRef(proposalId,application.application_id,application.source.handoff_packet_ref);
    assertHandoffReady({application,record,state,failureReceiptRef});
    assertHandoffSourcePrecondition({application,record,state});
    await verifyRouteRepository({callerId,correlationId,route:state.route});
    const events=await readAllEvents(parseIdeaId(proposalId));
    const notes=events.filter(event=>event.event_type==="handoff-prepared" && event.proposal_id===proposalId &&
      event.record_version===application.source.record_version);
    const summary=[notes.length===1 && notes[0].summary,record.body].filter(Boolean).join("\n\n");
    return {sourceId:proposalId,version:application.source.record_version,title:record.title,
      summary,owner:targetOwnerRepo(state)};
  }

  async function applyHandoff({
    intake,
    application,
    callerId,
    correlationId,
    proposalId,
  }) {
    assertProposalHandoffApplication(application);
    assertHandoffApplicationBinding({ application, callerId, proposalId });
    const { events: existingEvents, record: initialRecord, recordId } =
      await getRecordAndEvents(proposalId);
    let record = initialRecord;
    let state = parseProposalState(
      record.workflowState,
      record.updatedAt ?? new Date().toISOString(),
    );
    const receiptRef = proposalHandoffApplicationReceiptRef(
      proposalId,
      application.application_id,
      application.source.handoff_packet_ref,
    );
    const failureReceiptRef = proposalHandoffApplicationFailureReceiptRef(
      proposalId,
      application.application_id,
      application.source.handoff_packet_ref,
    );
    const existingAppliedEvent = existingEvents.find(
      (event) => event.command_id === application.application_id &&
        event.event_type === "handoff-applied",
    );

    if (intake && !intake.recover && (record.deliveryRef || application.source.record_version !== proposalRecordVersion(record.lockVersion))) {
      throw new HttpError(409,"proposal_version_stale","The proposal changed. Review its current version before sending it again.");
    }
    if (state.handoff.state === "applied") {
      if (
        state.handoff.packet_ref !== application.source.handoff_packet_ref ||
        state.handoff.target_receipt_ref !== receiptRef
      ) {
        throw new HttpError(
          409,
          "proposal_handoff_already_applied",
          "Proposal handoff was already applied by a different application request.",
        );
      }
      intake?.beforeApply();
      const event = existingAppliedEvent ?? buildHandoffApplicationEvent({
        application,
        occurredAt: state.updated_at,
        receiptRef,
        recordVersion: proposalRecordVersion(record.lockVersion),
      });
      if (!existingAppliedEvent) {
        await openProjectClient.addProposalEvent({
          raw: encodeProposalEvent(event),
          recordId,
        });
      }
      const finalEvents = existingAppliedEvent
        ? existingEvents
        : [...existingEvents, event];
      const projection = projectionFromRecord(record, finalEvents);
      return handoffApplicationResult({
        application,
        event,
        events: finalEvents,
        projection,
        receiptRef,
        replayed: true,
      });
    }

    assertHandoffReady({ application, failureReceiptRef, record, state });
    assertHandoffSourcePrecondition({ application, record, state });
    await verifyRouteRepository({callerId, correlationId, route: state.route});
    audit?.emit({
      application_id: application.application_id,
      caller: { id: callerId },
      correlation_id: correlationId,
      event_type: "proposal.handoff.application.requested",
      proposal_id: proposalId,
      status: "requested",
    });

    intake?.beforeApply();
    let target;
    try {
      target = await deliveryIngressService.apply({
        envelope: deliveryIngressEnvelope({
          application,
          receiptRef,
          record,
          state,
        }),
        sourceContext: { currentRecord: record, recordId },
      });
    } catch (error) {
      if (intake || isDeliveryIngressPreconditionError(error)) {
        throw error;
      }
      const failedAt = timestampAfter(state.updated_at);
      const failureState = applyProposalHandoffApplicationFailureToState({
        currentState: state,
        failedAt,
        failureReceiptRef,
        packetRef: application.source.handoff_packet_ref,
      });
      try {
        record = await openProjectClient.applyProposalWorkflowMutation({
          currentRecord: record,
          decisionNotes: undefined,
          expectedLockVersion: record.lockVersion,
          recordId,
          status: "accepted",
          triageSummary: undefined,
          workflowState: failureState,
        });
        const failureEvent = buildHandoffApplicationFailureEvent({
          application,
          failedAt,
          failureReceiptRef,
          recordVersion: proposalRecordVersion(record.lockVersion),
        });
        const priorFailure = existingEvents.find(
          (entry) => entry.event_id === failureEvent.event_id &&
            entry.receipt_refs.includes(failureReceiptRef),
        );
        if (!priorFailure) {
          await openProjectClient.addProposalEvent({
            raw: encodeProposalEvent(failureEvent),
            recordId,
          });
        }
        audit?.emit({
          application_id: application.application_id,
          caller: { id: callerId },
          correlation_id: correlationId,
          event_type: "proposal.handoff.application.failed",
          proposal_id: proposalId,
          receipt_ref: failureReceiptRef,
          status: "blocked",
        });
      } catch (evidenceError) {
        audit?.emit({
          application_id: application.application_id,
          caller: { id: callerId },
          correlation_id: correlationId,
          event_type: "proposal.handoff.application.failure-evidence-failed",
          proposal_id: proposalId,
          status: "failed",
        });
        throw new HttpError(
          502,
          "proposal_target_application_failure_unrecorded",
          "Delivery application failed and OOS could not durably record the blocked result.",
          { application_id: application.application_id },
        );
      }
      throw new HttpError(
        502,
        "proposal_target_application_failed",
        "Delivery application failed. Refresh the Proposal and retry the same application id after the target is available.",
        {
          application_id: application.application_id,
          failure_receipt_ref: failureReceiptRef,
          retryable: true,
        },
      );
    }
    record = target.sourceRecord;
    state = parseProposalState(
      record.workflowState,
      record.updatedAt ?? new Date().toISOString(),
    );
    const appliedAt = timestampAfter(state.updated_at);
    const workflowState = applyProposalHandoffApplicationToState({
      appliedAt,
      currentState: state,
      packetRef: application.source.handoff_packet_ref,
      receiptRef,
      targetRecordRef: target.result.target.record_ref,
    });
    try {
      record = await openProjectClient.applyProposalWorkflowMutation({
        currentRecord: record,
        decisionNotes: undefined,
        expectedLockVersion: record.lockVersion,
        recordId,
        status: "accepted",
        triageSummary: undefined,
        workflowState,
      });
    } catch (error) {
      const recoveredRecord = await openProjectClient.getIdea(recordId);
      const recoveredState = parseProposalState(
        recoveredRecord.workflowState,
        recoveredRecord.updatedAt ?? new Date().toISOString(),
      );
      const mutationCommitted =
        recoveredState.handoff.state === "applied" &&
        recoveredState.handoff.packet_ref === application.source.handoff_packet_ref &&
        recoveredState.handoff.target_receipt_ref === receiptRef &&
        recoveredState.handoff.target_record_ref === target.result.target.record_ref;
      if (!mutationCommitted) {
        throw error;
      }
      record = recoveredRecord;
    }
    let event = buildHandoffApplicationEvent({
      application,
      occurredAt: appliedAt,
      receiptRef,
      recordVersion: proposalRecordVersion(record.lockVersion),
    });
    let finalEvents;
    try {
      await openProjectClient.addProposalEvent({
        raw: encodeProposalEvent(event),
        recordId,
      });
      finalEvents = [...existingEvents, event];
    } catch (error) {
      const recoveredEvents = await readAllEvents(recordId);
      const recoveredEvent = recoveredEvents.find(
        (entry) => entry.command_id === application.application_id &&
          entry.event_type === "handoff-applied" &&
          entry.receipt_refs.includes(receiptRef),
      );
      if (!recoveredEvent) {
        throw error;
      }
      event = recoveredEvent;
      finalEvents = recoveredEvents;
    }
    finalEvents.sort((left, right) =>
      left.occurred_at.localeCompare(right.occurred_at) ||
      left.event_id.localeCompare(right.event_id));
    const projection = projectionFromRecord(record, finalEvents);
    const result = handoffApplicationResult({
      application,
      event,
      events: finalEvents,
      projection,
      receiptRef,
      replayed: false,
    });
    audit?.emit({
      application_id: application.application_id,
      caller: { id: callerId },
      correlation_id: correlationId,
      event_type: "proposal.handoff.application.acknowledged",
      proposal_id: proposalId,
      receipt_ref: receiptRef,
      status: "succeeded",
      target_record_ref: target.result.target.record_ref,
    });
    return result;
  }

  async function acknowledgePrototypeHandoff({
    callerId,
    correlationId,
    evaluation,
    targetResult,
  }) {
    const proposalId = evaluation.proposal.proposal_id;
    if (evaluation.caller_id !== callerId) {
      throw new HttpError(403, "proposal_handoff_operator_binding_mismatch", "Proposal target application operator must match the authenticated caller.");
    }
    const { events: existingEvents, record: initialRecord, recordId } = await getRecordAndEvents(proposalId);
    let record = initialRecord;
    let state = parseProposalState(record.workflowState, record.updatedAt ?? new Date().toISOString());
    const receiptRef = targetResult.receipt.receipt_ref;
    const targetRecordRef = targetResult.receipt.target_record_ref;
    const application = {
      application_id: evaluation.application_id,
      proposal_id: proposalId,
      operator: { id: callerId },
    };
    const existingEvent = existingEvents.find((entry) => entry.command_id === evaluation.application_id && entry.event_type === "handoff-applied");
    if (state.handoff.state === "applied") {
      if (state.handoff.packet_ref !== evaluation.proposal.handoff_packet_ref || state.handoff.target_receipt_ref !== receiptRef || state.handoff.target_record_ref !== targetRecordRef) {
        throw new HttpError(409, "proposal_handoff_already_applied", "Proposal handoff was already applied by a different target application.");
      }
      const event = existingEvent ?? buildHandoffApplicationEvent({ application, occurredAt: state.updated_at, receiptRef, recordVersion: proposalRecordVersion(record.lockVersion), target: "prototype" });
      if (!existingEvent) await openProjectClient.addProposalEvent({ raw: encodeProposalEvent(event), recordId });
      const finalEvents = existingEvent ? existingEvents : [...existingEvents, event];
      return { event, history: assertProposalHistory({ schema_version: 1, proposal_id: proposalId, record_version: proposalRecordVersion(record.lockVersion), events: finalEvents.slice(-100), next_cursor: null }), projection: projectionFromRecord(record, finalEvents), replayed: true };
    }
    const currentVersion = proposalRecordVersion(record.lockVersion);
    if (record.status !== "accepted" || state.route?.target !== "prototype" || state.handoff.state !== "ready" ||
        state.handoff.packet_ref !== evaluation.proposal.handoff_packet_ref || state.route.source_custody.repository_gate_state !== "resolved" ||
        evaluation.proposal.record_ref !== record.recordRef || evaluation.proposal.record_version !== currentVersion) {
      throw new HttpError(409, "proposal_prototype_application_stale", "Proposal or repository-gate state changed before Prototype target acknowledgement.", {
        current_record_ref: record.recordRef,
        current_record_version: currentVersion,
        current_status: record.status,
        current_handoff_state: state.handoff.state,
      });
    }
    const appliedAt = timestampAfter(state.updated_at);
    const workflowState = applyProposalHandoffApplicationToState({ appliedAt, currentState: state, packetRef: evaluation.proposal.handoff_packet_ref, receiptRef, targetRecordRef });
    try {
      record = await openProjectClient.applyProposalWorkflowMutation({ currentRecord: record, decisionNotes: undefined, expectedLockVersion: record.lockVersion, recordId, status: "accepted", triageSummary: undefined, workflowState });
    } catch (error) {
      const recovered = await openProjectClient.getIdea(recordId);
      const recoveredState = parseProposalState(recovered.workflowState, recovered.updatedAt ?? new Date().toISOString());
      if (recoveredState.handoff.state !== "applied" || recoveredState.handoff.target_receipt_ref !== receiptRef || recoveredState.handoff.target_record_ref !== targetRecordRef) throw error;
      record = recovered;
    }
    let event = buildHandoffApplicationEvent({ application, occurredAt: appliedAt, receiptRef, recordVersion: proposalRecordVersion(record.lockVersion), target: "prototype" });
    let finalEvents;
    try {
      await openProjectClient.addProposalEvent({ raw: encodeProposalEvent(event), recordId });
      finalEvents = [...existingEvents, event];
    } catch (error) {
      const recoveredEvents = await readAllEvents(recordId);
      const recovered = recoveredEvents.find((entry) => entry.command_id === evaluation.application_id && entry.event_type === "handoff-applied" && entry.receipt_refs.includes(receiptRef));
      if (!recovered) throw error;
      event = recovered; finalEvents = recoveredEvents;
    }
    finalEvents.sort((left, right) => left.occurred_at.localeCompare(right.occurred_at) || left.event_id.localeCompare(right.event_id));
    const projection = projectionFromRecord(record, finalEvents);
    audit?.emit({ application_id: evaluation.application_id, caller: { id: callerId }, correlation_id: correlationId, event_type: "proposal.prototype-application.acknowledged", proposal_id: proposalId, receipt_ref: receiptRef, status: "succeeded", target_record_ref: targetRecordRef });
    return { event, history: assertProposalHistory({ schema_version: 1, proposal_id: proposalId, record_version: projection.record_version, events: finalEvents.slice(-100), next_cursor: null }), projection, replayed: false };
  }

  // A source commit may succeed even if its response is lost. Recheck
  // the affected proposal even if the project timestamp did not move.
  const tracked=operation=>async input=>{
    try { return await operation(input); }
    finally {overviewReader.invalidate(input?.proposalId??input?.evaluation?.proposal?.proposal_id);}
  };
  return {
    async getOverview(selection,loadReceipts,correlationId) {
      const result=await overviewReader.read(selection,loadReceipts);
      assertProposalContract("overview-result.schema.json",result,"Proposal overview");
      audit?.emit({event_type:"proposal.overview.read",caller:{id:"governance-operations-console"},
        correlation_id:correlationId,status:"succeeded",view:result.view,record_count:result.rows?.length??0});
      return result;
    },
    closeOverview:overviewReader.close,
    applyCommand:tracked(applyCommand),
    checkRepositoryReadiness,
    resolveRepositoryGate:tracked(resolveRepositoryGate),
    describeHandoff,
    applyHandoff:tracked(applyHandoff),
    acknowledgePrototypeHandoff:tracked(acknowledgePrototypeHandoff),
    getEvent,
    getHistory,
    getProjection,
    async handoffEvent(proposalId, receiptRef, packetRef) {
      return appliedEvent(await readAllEvents(parseIdeaId(proposalId)), proposalId, receiptRef, packetRef);
    },
    async getIntakeEvidence(request) {
      // Reuse the trusted journal already read for this individual projection.
      // Do not add journal reads to the batched register or expose the journal.
      const {projection, events} = await readProjection(request);
      const {handoff} = projection;
      const event = handoff.state === "applied" && projection.route?.target === "delivery"
        ? appliedEvent(events, request.proposalId, handoff.target_receipt_ref, handoff.packet_ref) : null;
      return {projection, event};
    },
    async intakePageReader(proposalIds) {
      const ids = [...new Set(proposalIds.map(parseIdeaId))];
      const records = await openProjectClient.getIntakeIdeas(ids);
      return async proposalId => {
        const record = records.get(parseIdeaId(proposalId));
        if (!record) return null;
        return projectionForRegister(record);
      };
    },
    getSnapshot,
    async registerVersion(callerId, selection) {
      if (!openProjectClient.probeIntakeSources) return null;
      const { cursor, ...scope } = selection;
      if (!["overview","summary","digest","search"].includes(scope.view)) return null;
      const stamp = await openProjectClient.probeIntakeSources({ proposalsOnly: scope.view === "overview" || scope.view === "digest" });
      return sourceRevisionDigest(["proposal-list-v2", callerId, scope, stamp]);
    },
    async getRegister({callerId,correlationId,...selection}={}) {
      const key = callerId && JSON.stringify([callerId, selection]);
      let operation = key && registerReads.get(key);
      if (!operation) {
        operation = readRegister({ ...selection, callerId });
        if (key) {
          registerReads.set(key, operation);
          const clear = () => registerReads.delete(key);
          operation.then(clear, clear);
        }
      }
      const result = await operation;
      assertProposalContract("register-result.schema.json",result,"Proposal register");
      audit?.emit({event_type:"proposal.register.read",caller:{id:callerId},correlation_id:correlationId,status:"succeeded",record_count:result.records.length,source_total:result.source_total,has_more:result.next_cursor!==null});
      return result;
    },
    verifyRepositoryForUse,
  };
}
