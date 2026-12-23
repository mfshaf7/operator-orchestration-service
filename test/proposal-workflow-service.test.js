import test from "node:test";
import assert from "node:assert/strict";

import { createProposalDeliveryIngressAdapter } from "../src/delivery-ingress/proposal-adapter.js";
import { createDeliveryIngressService } from "../src/delivery-ingress/service.js";
import { HttpError } from "../src/errors.js";
import { encodeProposalEvent } from "../src/proposal-workflow/event-codec.js";
import { createProposalWorkflowService } from "../src/proposal-workflow/service.js";
import {
  defaultProposalState,
  proposalCommandReceiptRef,
  proposalEventId,
  proposalHandoffApplicationReceiptRef,
} from "../src/proposal-workflow/state.js";

const NOW = "2026-08-16T03:10:00.000Z";
const AUTOMATION_USER_REF = "/api/v3/users/5";

test("Proposal snapshot preserves existing Delivery linkage without inventing route receipts or mutating the source", async () => {
  const h = createHarness({currentRecord: record({status: "accepted", deliveryRef: "openproject://work_packages/901"})});
  const result = await h.service.getSnapshot({callerId: "governance-operations-console", proposalId: "idea-851"});
  assert.equal(result.projection.delivery_ref, "openproject://work_packages/901");
  assert.equal(result.projection.status, "accepted");
  assert.equal(result.projection.route, null);
  assert.equal(result.projection.handoff.state, "not-requested");
  assert.equal(result.history.events.length, 0);
  assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 0);
});

function pendingRepositoryRecord() {
  const state = readyPrototypeState();
  state.route.source_custody = { classification: "new-repo-required", repository_mode: "new",
    repository_gate_state: "pending", owner: null, source_ref: null, rationale: "Provision the product source." };
  state.handoff = defaultProposalState(NOW).handoff;
  return record({ status: "accepted", workflowState: JSON.stringify(state), operatorDecisionNotes: "Original accepted decision." });
}

function repositoryResolution() {
  return { schema_version: 1, resolution_id: "repository-resolution:851:review-1", proposal_id: "idea-851",
    source: { record_ref: "openproject://work_packages/851", record_version: "version-17", projection_state: "current", status: "accepted" },
    operator: { id: "governance-operations-console" }, repository_request_ref: "repo-request://proposal/idea-851",
    custody_request_id: "repository-custody-request:todo", custody_receipt_ref: { uri: "oos://receipts/repository-custody/todo.json", digest: `sha256:${"a".repeat(64)}` },
    notes: "Use the successfully provisioned private product repository." };
}

function successfulRepositoryCustody() {
  return { status: "succeeded", receipt: { outcome: "succeeded" }, receipt_ref: repositoryResolution().custody_receipt_ref,
    request: { request_id: repositoryResolution().custody_request_id, action: "provision-new",
      correlation: {correlation_id: "repo-request://proposal/idea-851"}, requested_custody: { workspace_owner_ref: "repo:todo" } },
    provider_readback: { repository_identity: { provider: "github", provider_repository_id: "12345" }, canonical_url: "https://github.com/example-workspace/todo" } };
}

test("Repository resolution preserves accepted Disposition and survives canonical cold read and replay", async () => {
  let evidenceReads = 0;
  const h = createHarness({ currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => { evidenceReads++; return successfulRepositoryCustody(); } });
  const input = { callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() };
  const result = await h.service.resolveRepositoryGate(input);
  assert.equal(result.replayed, false);
  assert.equal(result.projection.route.target, "prototype");
  assert.equal(result.projection.route.source_custody.repository_gate_state, "resolved");
  assert.equal(result.projection.route.source_custody.owner, "repo:todo");
  assert.equal(result.projection.route.source_custody.source_ref, "https://github.com/example-workspace/todo");
  assert.equal(result.projection.decision_notes, "Original accepted decision.");
  assert.equal(result.projection.handoff.state, "not-requested");
  assert.equal(JSON.parse(h.storedRecord().workflowState).last_accepted_command, null);
  assert.equal(result.event.event_type, "repository-gate-resolved");
  assert.equal(result.projection.repository_resolution.receipt_ref, result.receipt.receipt_ref);
  const cold = await h.service.getProjection({ callerId: input.callerId, proposalId: input.proposalId });
  assert.deepEqual(cold.repository_resolution, result.projection.repository_resolution);
  const replay = await h.service.resolveRepositoryGate(input);
  assert.equal(replay.replayed, true);
  assert.equal(evidenceReads, 1);
  assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 1);
});

for (const [failure, expectedFailure] of [
  ["wrong-operator", { code: "proposal_operator_binding_mismatch" }],
  ["wrong-request", { code: "proposal_repository_request_mismatch" }],
  ["stale-source", { code: "proposal_version_stale" }],
  ["changed-receipt", { code: "proposal_repository_custody_not_proven" }],
  ["denied", { code: "proposal_repository_custody_not_proven" }],
  ["unavailable", { code: "proposal_repository_custody_unavailable" }],
  ["injected-owner", { code: "proposal_contract_invalid" }],
]) {
  test(`Repository resolution denies ${failure} before canonical mutation`, async () => {
    const resolution = repositoryResolution();
    const custody = successfulRepositoryCustody();
    if (failure === "wrong-operator") resolution.operator.id = "unrelated-caller";
    if (failure === "wrong-request") resolution.repository_request_ref = "repo-request://proposal/idea-852";
    if (failure === "stale-source") resolution.source.record_version = "version-16";
    if (failure === "changed-receipt") resolution.custody_receipt_ref.digest = `sha256:${"b".repeat(64)}`;
    if (failure === "denied") custody.status = "denied";
    if (failure === "injected-owner") resolution.resolved_owner = "repo:other";
    const h = createHarness({ currentRecord: pendingRepositoryRecord(),
      ...(failure !== "unavailable" ? { readRepositoryCustody: async () => custody } : {}) });
    await assert.rejects(h.service.resolveRepositoryGate({ callerId: "governance-operations-console", proposalId: "idea-851", resolution }), expectedFailure);
    assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 0);
  });
}

for (const interruption of ["mutationFailureAfterCommit", "addEventFailureAfterCommit"]) {
  test(`Repository resolution repairs ${interruption} without duplicate source mutation`, async () => {
    const h = createHarness({ currentRecord: pendingRepositoryRecord(), [interruption]: true, readRepositoryCustody: async () => successfulRepositoryCustody() });
    const input = { callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() };
    await assert.rejects(h.service.resolveRepositoryGate(input), /socket closed/);
    const result = await h.service.resolveRepositoryGate(input);
    assert.equal(result.replayed, true);
    assert.equal(result.projection.repository_resolution.receipt_ref, result.receipt.receipt_ref);
    assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 1);
    assert.equal(result.history.events.filter((event) => event.event_type === "repository-gate-resolved").length, 1);
  });
}

test("Repository resolution rejects changed logical replay and already resolved gates", async () => {
  const h = createHarness({ currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => successfulRepositoryCustody() });
  const input = { callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() };
  await h.service.resolveRepositoryGate(input);
  await assert.rejects(h.service.resolveRepositoryGate({ ...input, resolution: { ...input.resolution, notes: "Different request content." } }), { code: "proposal_command_id_conflict" });
  await assert.rejects(h.service.resolveRepositoryGate({ ...input, resolution: { ...input.resolution, resolution_id: "resolution:new", source: { ...input.resolution.source, record_version: "version-18" } } }), { code: "proposal_repository_gate_not_pending" });
});

test("cold browser can recover exact persisted acknowledgement after source commit and lost response", async () => {
  const h = createHarness({ currentRecord: pendingRepositoryRecord(), mutationFailureAfterCommit: true,
    readRepositoryCustody: async () => successfulRepositoryCustody() });
  const input = { callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() };
  await assert.rejects(h.service.resolveRepositoryGate(input), /socket closed/);
  const restarted = h.reopen();
  const projection = await restarted.getProjection({ callerId: input.callerId, proposalId: input.proposalId });
  assert.equal(projection.repository_resolution_history_pending, true);
  const register = await restarted.getRegister({ callerId: input.callerId });
  assert.equal(register.records[0].projection.repository_resolution_history_pending, true);
  assert.equal(register.records[0].history.events.length, 0);
  const countRequest = {callerId:input.callerId, view:"summary",query:"confirm repo"};
  assert.equal((await restarted.getRegister(countRequest)).counts["waiting-on-repository"], 1);
  const ready = {callerId:input.callerId, view:"summary", query:"handoff review"};
  const before = await restarted.getRegister(ready);
  assert.equal(before.counts["ready-to-route"], 0);
  assert.equal(before.recheck_required, true);
  assert.equal((await restarted.getRegister({callerId:input.callerId,view:"overview"})).recheck_required,true);
  const pendingOverview=await h.service.getOverview({view:"workspace"});
  assert.deepEqual(pendingOverview.counts,{review:0,repository:0,confirmation:1});
  const pendingPage=await h.service.getOverview({view:"requests",status:"confirmation"});
  assert.equal(pendingPage.rows[0].recovery.receipt_ref,projection.repository_resolution.receipt_ref);
  const persisted = projection.repository_resolution;
  const rebuilt = { schema_version: 1, resolution_id: persisted.resolution_id, proposal_id: persisted.proposal_id,
    operator: input.resolution.operator, source: { ...input.resolution.source, record_version: persisted.source_version },
    repository_request_ref: persisted.repository_request_ref, custody_request_id: persisted.custody_request_id,
    custody_receipt_ref: persisted.custody_receipt_ref, notes: persisted.notes };
  const result = await restarted.resolveRepositoryGate({ ...input, resolution: rebuilt });
  assert.equal(result.replayed, true);
  assert.equal(result.projection.repository_resolution_history_pending, false);
  assert.equal((await restarted.getRegister({ callerId: input.callerId })).records[0].projection.repository_resolution_history_pending, false);
  const repairedOverview=await h.service.getOverview({view:"workspace"});
  assert.notEqual(repairedOverview.revision,pendingOverview.revision);
  assert.deepEqual(repairedOverview.counts,{review:1,repository:0,confirmation:0});
  const attached=await h.service.getOverview({view:"attachments",revision:repairedOverview.revision,ids:"repository-custody-request:other,"+persisted.custody_request_id});
  assert.deepEqual(attached.rows,[{id:"idea-851",index:1}]);
  assert.equal((await restarted.getRegister(countRequest)).counts["waiting-on-repository"], 0);
  const repaired = await restarted.getRegister(ready);
  assert.equal(repaired.counts["ready-to-route"], 1);
  assert.equal(repaired.recheck_required, undefined);
  assert.equal((await restarted.getRegister({callerId:input.callerId,view:"summary"})).counts["ready-to-route"], 1);
  assert.equal(result.event.occurred_at, persisted.recorded_at);
  assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 1);
});

test("current Repository resolution remains visible after the bounded recent-receipt ring advances", async () => {
  const initial = createHarness({ currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => successfulRepositoryCustody() });
  await initial.service.resolveRepositoryGate({ callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() });
  const currentRecord = initial.storedRecord();
  const state = JSON.parse(currentRecord.workflowState);
  state.receipt_refs = [];
  currentRecord.workflowState = JSON.stringify(state);
  const cold = createHarness({ currentRecord, readRepositoryCustody: async () => successfulRepositoryCustody() });
  const projection = await cold.service.getProjection({ callerId: "governance-operations-console", proposalId: "idea-851" });
  assert.equal(projection.repository_resolution.receipt_ref, state.repository_resolution.receipt_ref);
  assert.equal(projection.repository_resolution_history_pending, true);
  const recovered = await cold.service.resolveRepositoryGate({ callerId: "governance-operations-console", proposalId: "idea-851", resolution: repositoryResolution() });
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.projection.repository_resolution_history_pending, false);
  assert.equal(cold.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 0);
});

function record(overrides = {}) {
  return {
    body: "Build the live Proposal integration.",
    deliveryRef: null,
    deliveryCloseoutNotes: null,
    evaluation: { notes: null },
    ideaId: "idea-851",
    lockVersion: 17,
    operator: { handle: "mfshaf7", id: "operator:workspace-owner" },
    operatorDecisionNotes: null,
    recordRef: "openproject://work_packages/851",
    source: {
      context_ref: { conversation_id: "proposal-851" },
      native_ref: { message_id: "851" },
      surface: "governance-operations-console",
    },
    status: "captured",
    title: "Live Proposal integration",
    triageSummary: null,
    updatedAt: NOW,
    workflowState: null,
    ...overrides,
  };
}

function triageCommand(overrides = {}) {
  return {
    schema_version: 1,
    command_id: "proposal-command:851:triage-1",
    authority: {
      record_system: "openproject",
      record_project: "workspace-proposals",
      mutation_adapter: "operator-orchestration-service",
    },
    proposal_id: "idea-851",
    source: {
      record_ref: "openproject://work_packages/851",
      record_version: "version-17",
      projection_state: "current",
      status: "captured",
    },
    operator: {
      id: "operator:workspace-owner",
      handle: "mfshaf7",
    },
    command: {
      type: "triage",
      summary: "The Proposal is ready for a bounded disposition decision.",
    },
    ...overrides,
  };
}

function readyDeliveryState(overrides = {}) {
  const state = defaultProposalState(NOW);
  state.route = {
    rationale: "The accepted Proposal extends the Console product.",
    source_custody: {
      classification: "existing-repo",
      owner: "governance-operations-console",
      rationale: "The existing product repository owns the source.",
      repository_gate_state: "resolved",
      repository_mode: "existing",
      source_ref: "repo:governance-operations-console",
    },
    target: "delivery",
  };
  state.handoff = {
    packet_ref: "proposal-packet:851",
    state: "ready",
    target_receipt_ref: null,
    target_record_ref: null,
  };
  return { ...state, ...overrides };
}

function readyPrototypeState(overrides = {}) {
  const state = readyDeliveryState();
  state.route = {
    rationale: "Explore the accepted Proposal in Prototype Studio.",
    source_custody: {
      classification: "existing-repo",
      owner: "workspace-prototype-studio",
      rationale: "Prototype Studio owns the exploring capture.",
      repository_gate_state: "resolved",
      repository_mode: "existing",
      source_ref: "repo:workspace-prototype-studio",
    },
    target: "prototype",
  };
  return { ...state, ...overrides };
}

function handoffApplication(overrides = {}) {
  return {
    application_id: "proposal-application:851:delivery-1",
    authority: {
      mutation_adapter: "operator-orchestration-service",
      record_project: "workspace-proposals",
      record_system: "openproject",
    },
    operator: {
      handle: "mfshaf7",
      id: "operator:workspace-owner",
    },
    proposal_id: "idea-851",
    schema_version: 1,
    source: {
      handoff_packet_ref: "proposal-packet:851",
      record_ref: "openproject://work_packages/851",
      record_version: "version-19",
      status: "accepted",
    },
    ...overrides,
  };
}

function createHarness({
  activities = [],
  addEventFailureAfterCommit = false,
  consumeFailures = 0,
  currentRecord = record(),
  mutationFailureAfterCommit = false,
  readRepositoryCustody,
  requireRepositoryReady = async () => {},
} = {}) {
  const calls = [];
  let storedRecord = structuredClone(currentRecord);
  let remainingConsumeFailures = consumeFailures;
  let shouldFailAddEvent = addEventFailureAfterCommit;
  let shouldFailMutation = mutationFailureAfterCommit;
  const openProjectClient = {
    async addProposalEvent(input) {
      calls.push(["addProposalEvent", input]);
      activities.push({
        comment: input.raw,
        createdAt: NOW,
        id: 301,
        userRef: AUTOMATION_USER_REF,
        version: storedRecord.lockVersion,
      });
      if (shouldFailAddEvent) {
        shouldFailAddEvent = false;
        throw new Error("socket closed after event commit");
      }
    },
    async applyProposalWorkflowMutation(input) {
      calls.push(["applyProposalWorkflowMutation", input]);
      storedRecord = {
        ...storedRecord,
        lockVersion: storedRecord.lockVersion + 1,
        operatorDecisionNotes:
          input.decisionNotes ?? storedRecord.operatorDecisionNotes,
        status: input.status,
        triageSummary: input.triageSummary ?? storedRecord.triageSummary,
        updatedAt: input.workflowState.updated_at,
        workflowState: JSON.stringify(input.workflowState),
      };
      if (shouldFailMutation) {
        shouldFailMutation = false;
        throw new Error("socket closed after workflow mutation commit");
      }
      return structuredClone(storedRecord);
    },
    async consumeAcceptedIdea(input) {
      calls.push(["consumeAcceptedIdea", input]);
      if (remainingConsumeFailures > 0) {
        remainingConsumeFailures -= 1;
        throw new Error("delivery target unavailable");
      }
      const deliveryCreated = !storedRecord.deliveryRef;
      if (deliveryCreated) {
        storedRecord = {
          ...storedRecord,
          deliveryRef: "openproject://work_packages/901",
          lockVersion: storedRecord.lockVersion + 1,
        };
      }
      return {
        deliveryCreated,
        deliveryRecord: {
          recordRef: storedRecord.deliveryRef,
          status: "new",
        },
        sourceRecord: structuredClone(storedRecord),
      };
    },
    async getIdea() {
      calls.push(["getIdea"]);
      return structuredClone(storedRecord);
    },
    async listIdeas({ limit, offset }) {
      return { items: [structuredClone(storedRecord)], total: 1, limit, offset };
    },
    async probeIntakeSources() {
      return {proposals:{total:1,latest:[851,storedRecord.lockVersion,storedRecord.updatedAt]}};
    },
    async getIntakeIdeas(ids) {
      assert.deepEqual(ids,[851]);
      return new Map([[851,structuredClone(storedRecord)]]);
    },
    async getProposalAutomationUserRef() {
      return AUTOMATION_USER_REF;
    },
    async listProposalActivities({ offset, pageSize }) {
      calls.push(["listProposalActivities", offset, pageSize]);
      return {
        count: activities.length,
        items: structuredClone(activities),
        offset,
        pageSize,
        total: activities.length,
      };
    },
  };
  return {
    calls,
    reopen: () => createProposalWorkflowService({ openProjectClient, readRepositoryCustody, requireRepositoryReady }),
    service: createProposalWorkflowService({
      deliveryIngressService: createDeliveryIngressService({
        adapters: {
          proposal: createProposalDeliveryIngressAdapter({ openProjectClient }),
        },
        clock: () => new Date(NOW),
      }),
      openProjectClient,
      readRepositoryCustody,
      requireRepositoryReady,
    }),
    storedRecord: () => structuredClone(storedRecord),
  };
}

function readyRecord(overrides = {}) {
  return record({
    lockVersion: 19,
    operatorDecisionNotes: "Accepted for governed Delivery.",
    status: "accepted",
    triageSummary: "The Proposal is ready for a target application.",
    workflowState: JSON.stringify(readyDeliveryState()),
    ...overrides,
  });
}

test("Proposal command applies once and returns projection, event, history, and owner receipt", async () => {
  const harness = createHarness();
  const command = triageCommand();
  const result = await harness.service.applyCommand({
    callerId: "operator:workspace-owner",
    command,
    correlationId: "correlation:proposal-851",
    proposalId: "idea-851",
  });

  assert.equal(result.replayed, false);
  assert.equal(result.projection.status, "triaged");
  assert.equal(result.projection.record_version, "version-18");
  assert.equal(result.event.event_type, "triaged");
  assert.equal(result.history.events.length, 1);
  assert.equal(result.receipt.owner, "operator-orchestration-service");
  assert.equal(
    result.receipt.receipt_ref,
    proposalCommandReceiptRef("idea-851", command),
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length,
    1,
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "addProposalEvent").length,
    1,
  );
});

test("Proposal command replay returns the durable event without another mutation", async () => {
  const command = triageCommand();
  const receiptRef = proposalCommandReceiptRef("idea-851", command);
  const event = {
    schema_version: 1,
    event_id: proposalEventId("idea-851", command.command_id),
    proposal_id: "idea-851",
    record_version: "version-18",
    event_type: "triaged",
    status_before: "captured",
    status_after: "triaged",
    actor: { kind: "operator", id: "operator:workspace-owner" },
    command_id: command.command_id,
    receipt_refs: [receiptRef],
    summary: command.command.summary,
    occurred_at: NOW,
  };
  const state = defaultProposalState(NOW);
  state.last_accepted_command = {
    command_id: command.command_id,
    command_type: "triage",
    accepted_at: NOW,
  };
  state.receipt_refs = [receiptRef];
  const harness = createHarness({
    activities: [{
      comment: encodeProposalEvent(event),
      createdAt: NOW,
      id: 301,
      userRef: AUTOMATION_USER_REF,
      version: 18,
    }],
    currentRecord: record({
      lockVersion: 19,
      status: "triaged",
      triageSummary: command.command.summary,
      workflowState: JSON.stringify(state),
    }),
  });

  const result = await harness.service.applyCommand({
    callerId: "operator:workspace-owner",
    command,
    correlationId: "correlation:proposal-851-replay",
    proposalId: "idea-851",
  });

  assert.equal(result.replayed, true);
  assert.equal(result.projection.record_version, "version-19");
  assert.equal(result.receipt.record_version, "version-18");
  assert.equal(
    harness.calls.some(([name]) => name === "applyProposalWorkflowMutation"),
    false,
  );
  assert.equal(
    harness.calls.some(([name]) => name === "addProposalEvent"),
    false,
  );
});

test("Proposal replay repairs a missing durable event without reapplying state", async () => {
  const command = triageCommand();
  const receiptRef = proposalCommandReceiptRef("idea-851", command);
  const state = defaultProposalState(NOW);
  state.last_accepted_command = {
    command_id: command.command_id,
    command_type: "triage",
    accepted_at: NOW,
  };
  state.receipt_refs = [receiptRef];
  const harness = createHarness({
    currentRecord: record({
      lockVersion: 19,
      status: "triaged",
      triageSummary: command.command.summary,
      workflowState: JSON.stringify(state),
    }),
  });

  const result = await harness.service.applyCommand({
    callerId: "operator:workspace-owner",
    command,
    correlationId: "correlation:proposal-851-repair",
    proposalId: "idea-851",
  });

  assert.equal(result.replayed, true);
  assert.equal(result.event.record_version, "version-18");
  assert.equal(result.projection.record_version, "version-19");
  assert.equal(result.receipt.record_version, "version-18");
  assert.equal(
    harness.calls.some(([name]) => name === "applyProposalWorkflowMutation"),
    false,
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "addProposalEvent").length,
    1,
  );
});

test("Proposal command rejects stale state and caller spoofing before mutation", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => harness.service.applyCommand({
      callerId: "operator:workspace-owner",
      command: triageCommand({
        source: {
          ...triageCommand().source,
          record_version: "version-16",
        },
      }),
      correlationId: "correlation:proposal-851-stale",
      proposalId: "idea-851",
    }),
    (error) => error instanceof HttpError && error.code === "proposal_version_stale",
  );
  await assert.rejects(
    () => harness.service.applyCommand({
      callerId: "governance-operations-console",
      command: triageCommand(),
      correlationId: "correlation:proposal-851-spoof",
      proposalId: "idea-851",
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "proposal_operator_binding_mismatch",
  );
  assert.equal(
    harness.calls.some(([name]) => name === "applyProposalWorkflowMutation"),
    false,
  );
});

test("Prototype without a source home cannot create a decision or ready handoff", async () => {
  const noRepositoryRoute = {
    target: "prototype",
    rationale: "Explore the idea in Prototype Studio.",
    source_custody: {
      classification: "non-source-work",
      repository_mode: "not-required",
      repository_gate_state: "not-required",
      owner: "workspace-proposals",
      source_ref: null,
      rationale: "No source was selected.",
    },
  };
  const state = defaultProposalState(NOW);
  state.route = noRepositoryRoute;
  const source = { record_ref: "openproject://work_packages/851", record_version: "version-17", projection_state: "current" };
  const cases = [
    {
      status: "triaged",
      workflowState: null,
      command: { type: "disposition", outcome: "accepted", route: noRepositoryRoute, notes: "Explore this proposal." },
      code: "proposal_prototype_source_home_required",
    },
    {
      status: "accepted",
      workflowState: JSON.stringify(state),
      command: { type: "handoff", result: "ready", route: noRepositoryRoute, notes: "Prepare this proposal.", packet_ref: "proposal-packet:851" },
      code: "proposal_prototype_source_home_required",
    },
    {
      status: "accepted",
      workflowState: JSON.stringify(state),
      command: { type: "handoff", result: "ready", route: readyPrototypeState().route, notes: "Prepare this proposal.", packet_ref: "proposal-packet:851" },
      code: "proposal_handoff_route_changed",
    },
  ];
  for (const { status, workflowState, command: payload, code } of cases) {
    const { service, calls } = createHarness({ currentRecord: record({ status, workflowState }) });
    const command = triageCommand({ source: { ...source, status }, command: payload });
    await assert.rejects(service.applyCommand({
      callerId: command.operator.id, proposalId: command.proposal_id, command,
    }), { code });
    assert.equal(calls.some(([name]) => name === "applyProposalWorkflowMutation" || name === "addProposalEvent"), false);
  }
});

test("Proposal handoff application creates Delivery once and replays from durable state", async () => {
  const harness = createHarness({ currentRecord: readyRecord() });
  const application = handoffApplication();

  const first = await harness.service.applyHandoff({
    application,
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-application",
    proposalId: "idea-851",
  });

  assert.equal(first.replayed, false);
  assert.equal(first.projection.status, "accepted");
  assert.equal(first.projection.handoff.state, "applied");
  assert.equal(
    first.projection.handoff.target_record_ref,
    "openproject://work_packages/901",
  );
  assert.equal(first.projection.record_version, "version-21");
  assert.equal(first.event.event_type, "handoff-applied");
  assert.equal(
    first.receipt.receipt_ref,
    proposalHandoffApplicationReceiptRef(
      "idea-851",
      application.application_id,
      application.source.handoff_packet_ref,
    ),
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "consumeAcceptedIdea").length,
    1,
  );
  assert.equal(
    harness.calls.find(([name]) => name === "consumeAcceptedIdea")[1].ownerRepo,
    "governance-operations-console",
  );

  const second = await harness.service.applyHandoff({
    application,
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-application-replay",
    proposalId: "idea-851",
  });

  assert.equal(second.replayed, true);
  assert.equal(second.receipt.receipt_ref, first.receipt.receipt_ref);
  assert.equal(second.receipt.target_record_ref, first.receipt.target_record_ref);
  assert.equal(
    harness.calls.filter(([name]) => name === "consumeAcceptedIdea").length,
    1,
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length,
    1,
  );
});

test("Proposal Prototype acknowledgement records the target-owned receipt once", async () => {
  const harness = createHarness({ currentRecord: readyRecord({ workflowState: JSON.stringify(readyPrototypeState()) }) });
  const evaluation = {
    application_id: "proposal-prototype-application:proposal-851:1",
    caller_id: "operator:workspace-owner",
    correlation_id: "correlation:proposal-target:851",
    proposal: {
      proposal_id: "idea-851",
      record_ref: "openproject://work_packages/851",
      record_version: "version-19",
      handoff_packet_ref: "proposal-packet:851",
    },
  };
  const targetResult = {
    receipt: {
      receipt_ref: `proposal-prototype-target-receipt:proposal-851:${"8".repeat(64)}`,
      target_record_ref: "record://prototype-captures/proposal-851",
    },
  };
  const first = await harness.service.acknowledgePrototypeHandoff({ callerId: "operator:workspace-owner", correlationId: evaluation.correlation_id, evaluation, targetResult });
  assert.equal(first.replayed, false);
  assert.equal(first.projection.handoff.state, "applied");
  assert.equal(first.projection.handoff.target_receipt_ref, targetResult.receipt.receipt_ref);
  assert.equal(first.event.summary, "Applied the prepared Proposal handoff to Prototype Studio.");
  const second = await harness.service.acknowledgePrototypeHandoff({ callerId: "operator:workspace-owner", correlationId: evaluation.correlation_id, evaluation, targetResult });
  assert.equal(second.replayed, true);
  assert.equal(harness.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 1);
});

test("Proposal Prototype acknowledgement rejects the wrong route before mutation", async () => {
  const harness = createHarness({ currentRecord: readyRecord() });
  await assert.rejects(harness.service.acknowledgePrototypeHandoff({
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-target:851",
    evaluation: { application_id: "proposal-prototype-application:proposal-851:1", caller_id: "operator:workspace-owner", proposal: { proposal_id: "idea-851", record_ref: "openproject://work_packages/851", record_version: "version-19", handoff_packet_ref: "proposal-packet:851" } },
    targetResult: { receipt: { receipt_ref: `proposal-prototype-target-receipt:proposal-851:${"8".repeat(64)}`, target_record_ref: "record://prototype-captures/proposal-851" } },
  }), (error) => error instanceof HttpError && error.code === "proposal_prototype_application_stale");
  assert.equal(harness.calls.some(([name]) => name === "applyProposalWorkflowMutation"), false);
});

test("Proposal handoff application rejects stale, spoofed, and unready requests", async () => {
  const staleHarness = createHarness({ currentRecord: readyRecord() });
  await assert.rejects(
    () => staleHarness.service.applyHandoff({
      application: handoffApplication({
        source: {
          ...handoffApplication().source,
          record_version: "version-18",
        },
      }),
      callerId: "operator:workspace-owner",
      correlationId: "correlation:proposal-851-stale-application",
      proposalId: "idea-851",
    }),
    (error) => error instanceof HttpError && error.code === "proposal_version_stale",
  );
  await assert.rejects(
    () => staleHarness.service.applyHandoff({
      application: handoffApplication(),
      callerId: "governance-operations-console",
      correlationId: "correlation:proposal-851-spoofed-application",
      proposalId: "idea-851",
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "proposal_handoff_operator_binding_mismatch",
  );

  const unresolvedState = readyDeliveryState();
  unresolvedState.handoff.state = "blocked";
  unresolvedState.route.source_custody = {
    classification: "new-repo-required",
    owner: null,
    rationale: "Repository custody is not resolved.",
    repository_gate_state: "pending",
    repository_mode: "new",
    source_ref: "repo-request:proposal-851",
  };
  const unresolvedHarness = createHarness({
    currentRecord: readyRecord({ workflowState: JSON.stringify(unresolvedState) }),
  });
  await assert.rejects(
    () => unresolvedHarness.service.applyHandoff({
      application: handoffApplication(),
      callerId: "operator:workspace-owner",
      correlationId: "correlation:proposal-851-unresolved-repo",
      proposalId: "idea-851",
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "proposal_handoff_not_ready",
  );
  assert.equal(
    staleHarness.calls.some(([name]) => name === "consumeAcceptedIdea"),
    false,
  );
  assert.equal(
    unresolvedHarness.calls.some(([name]) => name === "consumeAcceptedIdea"),
    false,
  );
});

test("Proposal handoff application repairs target-backlink partial success", async () => {
  const harness = createHarness({
    currentRecord: readyRecord({
      deliveryRef: "openproject://work_packages/901",
      lockVersion: 20,
    }),
  });

  const result = await harness.service.applyHandoff({
    application: handoffApplication(),
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-backlink-recovery",
    proposalId: "idea-851",
  });

  assert.equal(result.replayed, false);
  assert.equal(result.projection.record_version, "version-21");
  assert.equal(result.projection.handoff.state, "applied");
  assert.equal(
    harness.calls.filter(([name]) => name === "consumeAcceptedIdea").length,
    1,
  );
});

test("Proposal handoff application records a target failure and permits version-refreshed retry", async () => {
  const harness = createHarness({
    consumeFailures: 1,
    currentRecord: readyRecord(),
  });
  const application = handoffApplication();

  await assert.rejects(
    () => harness.service.applyHandoff({
      application,
      callerId: "operator:workspace-owner",
      correlationId: "correlation:proposal-851-target-failure",
      proposalId: "idea-851",
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "proposal_target_application_failed" &&
      error.details?.retryable === true,
  );

  const blockedRecord = harness.storedRecord();
  const blockedState = JSON.parse(blockedRecord.workflowState);
  assert.equal(blockedRecord.status, "accepted");
  assert.equal(blockedState.handoff.state, "blocked");
  assert.match(
    blockedState.receipt_refs.at(-1),
    /^proposal-target-failure-receipt:/,
  );

  const retry = await harness.service.applyHandoff({
    application: handoffApplication({
      source: {
        ...application.source,
        record_version: "version-20",
      },
    }),
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-target-retry",
    proposalId: "idea-851",
  });

  assert.equal(retry.replayed, false);
  assert.equal(retry.projection.handoff.state, "applied");
  assert.deepEqual(
    retry.history.events.map((event) => event.event_type),
    ["target-application-failed", "handoff-applied"],
  );
  assert.equal(
    harness.calls.filter(([name]) => name === "consumeAcceptedIdea").length,
    2,
  );
});

test("Proposal handoff application recovers committed state and event writes", async () => {
  for (const failureMode of ["mutation", "event"]) {
    const harness = createHarness({
      addEventFailureAfterCommit: failureMode === "event",
      currentRecord: readyRecord(),
      mutationFailureAfterCommit: failureMode === "mutation",
    });
    const result = await harness.service.applyHandoff({
      application: handoffApplication(),
      callerId: "operator:workspace-owner",
      correlationId: `correlation:proposal-851-${failureMode}-recovery`,
      proposalId: "idea-851",
    });

    assert.equal(result.replayed, false);
    assert.equal(result.projection.handoff.state, "applied");
    assert.equal(result.history.events.at(-1).event_type, "handoff-applied");
  }
});

test("Proposal handoff application repairs a missing event but rejects a new application id", async () => {
  const application = handoffApplication();
  const receiptRef = proposalHandoffApplicationReceiptRef(
    "idea-851",
    application.application_id,
    application.source.handoff_packet_ref,
  );
  const state = readyDeliveryState();
  state.handoff = {
    packet_ref: application.source.handoff_packet_ref,
    state: "applied",
    target_receipt_ref: receiptRef,
    target_record_ref: "openproject://work_packages/901",
  };
  state.receipt_refs = [receiptRef];
  const harness = createHarness({
    currentRecord: readyRecord({
      deliveryRef: "openproject://work_packages/901",
      lockVersion: 21,
      workflowState: JSON.stringify(state),
    }),
  });

  const replay = await harness.service.applyHandoff({
    application,
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-event-repair",
    proposalId: "idea-851",
  });
  assert.equal(replay.replayed, true);
  assert.equal(
    harness.calls.filter(([name]) => name === "addProposalEvent").length,
    1,
  );

  await assert.rejects(
    () => harness.service.applyHandoff({
      application: handoffApplication({
        application_id: "proposal-application:851:delivery-2",
      }),
      callerId: "operator:workspace-owner",
      correlationId: "correlation:proposal-851-conflicting-application",
      proposalId: "idea-851",
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "proposal_handoff_already_applied",
  );
});

test("Proposal history ignores event-like comments not authored by OOS", async () => {
  const command = triageCommand();
  const receiptRef = proposalCommandReceiptRef("idea-851", command);
  const event = {
    schema_version: 1,
    event_id: proposalEventId("idea-851", command.command_id),
    proposal_id: "idea-851",
    record_version: "version-17",
    event_type: "triaged",
    status_before: "captured",
    status_after: "triaged",
    actor: { kind: "operator", id: "operator:workspace-owner" },
    command_id: command.command_id,
    receipt_refs: [receiptRef],
    summary: command.command.summary,
    occurred_at: NOW,
  };
  const harness = createHarness({
    activities: [{
      comment: encodeProposalEvent(event),
      createdAt: NOW,
      id: 301,
      userRef: "/api/v3/users/99",
      version: 17,
    }],
  });

  const history = await harness.service.getHistory({
    callerId: "operator:workspace-owner",
    correlationId: "correlation:proposal-851-history",
    cursor: null,
    proposalId: "idea-851",
  });
  assert.deepEqual(history.events, []);
});

test("Proposal snapshot preserves native projection/history with one record and event scan", async () => {
  const h = createHarness();
  const input = { callerId: "governance-operations-console", proposalId: "idea-851" };
  const expectedProjection = await h.service.getProjection(input);
  const expectedHistory = await h.service.getHistory(input);
  h.calls.length = 0;
  const snapshot = await h.service.getSnapshot(input);
  assert.deepEqual(snapshot.projection, expectedProjection);
  assert.deepEqual(snapshot.history, expectedHistory);
  assert.equal(h.calls.filter(([name]) => name === "getIdea").length, 1);
  assert.equal(h.calls.filter(([name]) => name === "listProposalActivities").length, 1);
  assert.equal(h.calls.some(([name]) => ["applyProposalWorkflowMutation", "addProposalEvent"].includes(name)), false);
});

for (const kind of ["unbound", "other-proposal", "unbound-existing-link"]) {
  test(`new repository confirmation rejects ${kind} custody before mutation`, async () => {
    const custody = successfulRepositoryCustody();
    if (kind === "unbound-existing-link") { custody.request.action = "link-existing"; custody.request.correlation.correlation_id = "standalone"; }
    if (kind === "unbound") custody.request.correlation.correlation_id = "repository-custody-request:standalone";
    if (kind === "other-proposal") custody.request.correlation.correlation_id = "repo-request://proposal/idea-852";
    const h = createHarness({currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => custody});
    await assert.rejects(h.service.resolveRepositoryGate({callerId:"governance-operations-console",proposalId:"idea-851",resolution:repositoryResolution()}),
      {code:"proposal_repository_creation_not_bound"});
    assert.equal(h.calls.filter(([name]) => name === "applyProposalWorkflowMutation").length, 0);
  });
}
test("historical committed acknowledgement recovers exact unbound custody without rewriting its decision", async () => {
  const custody = successfulRepositoryCustody();
  const h = createHarness({currentRecord:pendingRepositoryRecord(),mutationFailureAfterCommit:true,readRepositoryCustody:async()=>custody});
  const input = {callerId:"governance-operations-console",proposalId:"idea-851",resolution:repositoryResolution()};
  await assert.rejects(h.service.resolveRepositoryGate(input), /socket closed/);
  // The persisted historical outcome must not be reinterpreted by a stricter new submission rule.
  custody.request.correlation.correlation_id = "repository-custody-request:legacy";
  custody.request.action = "link-existing";
  const result = await h.reopen().resolveRepositoryGate(input);
  assert.equal(result.replayed,true);
  assert.equal(result.projection.repository_resolution_history_pending,false);
  assert.equal(h.calls.filter(([name])=>name==="applyProposalWorkflowMutation").length,1);
});

test("explicit request-bound attachment fulfils the requirement without claiming provider creation",async()=>{
 const custody=successfulRepositoryCustody();custody.request.action="link-existing";
 const h=createHarness({currentRecord:pendingRepositoryRecord(),readRepositoryCustody:async()=>custody});
 const result=await h.service.resolveRepositoryGate({callerId:"governance-operations-console",proposalId:"idea-851",resolution:repositoryResolution()});
 assert.equal(result.projection.repository_resolution.custody_request_id,repositoryResolution().custody_request_id);
 assert.equal(result.projection.route.source_custody.repository_gate_state,"resolved");
});

test("successful repository creation cannot resolve a Proposal use gate before current onboarding is ready", async () => {
  for (const status of [409, 503]) {
    let readinessReads = 0;
    const h = createHarness({currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => successfulRepositoryCustody(),
      requireRepositoryReady: async ({repoName}) => { readinessReads++; assert.equal(repoName, 'todo'); throw new HttpError(status, 'repository_not_admitted', 'Synthetic not-ready authority'); }});
    await assert.rejects(h.service.resolveRepositoryGate({callerId:'governance-operations-console',proposalId:'idea-851',resolution:repositoryResolution()}), error => error.statusCode === status && error.code === (status === 409 ? 'proposal_repository_onboarding_required' : 'proposal_repository_readiness_unavailable'));
    assert.equal(readinessReads, 1);
    assert.equal(h.calls.filter(([name]) => name === 'applyProposalWorkflowMutation' || name === 'addProposalWorkflowEvent').length, 0);
    assert.equal((await h.service.getProjection({callerId:'governance-operations-console',proposalId:'idea-851'})).route.source_custody.repository_gate_state,'pending');
  }
});

test("explicit route readiness checks only the exact retained selection and leave the Proposal pending", async () => {
  const resolution = repositoryResolution();
  const input = { source: resolution.source, custody_request_id: resolution.custody_request_id, custody_receipt_ref: resolution.custody_receipt_ref };
  let checked = 0;
  const harness = createHarness({ currentRecord: pendingRepositoryRecord(), readRepositoryCustody: async () => successfulRepositoryCustody(),
    requireRepositoryReady: async ({ target, repoName }) => { assert.equal(target, "prototype"); assert.equal(repoName, "todo"); checked++; } });
  const command = { callerId: "governance-operations-console", proposalId: "idea-851", input };
  await assert.rejects(harness.service.checkRepositoryReadiness({ ...command, input: { ...input, source: { ...input.source, record_version: "version-99" } } }), { code: "proposal_version_stale" });
  await assert.rejects(harness.service.checkRepositoryReadiness({ ...command, input: { ...input, custody_request_id: "repository-custody-request:other" } }), { code: "proposal_repository_custody_not_proven" });
  assert.equal(checked, 0);
  assert.equal((await harness.service.checkRepositoryReadiness(command)).ready, true);
  assert.equal(checked, 1);
  assert.equal((await harness.service.getProjection(command)).route.source_custody.repository_gate_state, "pending");
  assert.equal(harness.calls.filter(([name]) => name === "applyProposalWorkflowMutation" || name === "addProposalWorkflowEvent").length, 0);
});

test("repository use is denied when the authoritative readiness reader is missing", async () => {
 const service=createProposalWorkflowService({openProjectClient:{}});
 await assert.rejects(service.verifyRepositoryForUse({callerId:'console',ownerRepo:'repo:todo'}),{code:'proposal_repository_readiness_unavailable'});
});


test("new disposition event retains its original notes and route after a later source update",async()=>{
 const h=createHarness({currentRecord:record({status:"triaged"})});
 const command=triageCommand({command_id:"proposal-command:851:decision-original",source:{record_ref:"openproject://work_packages/851",record_version:"version-17",projection_state:"current",status:"triaged"},command:{type:"disposition",outcome:"accepted",notes:"Original reviewed decision",route:readyDeliveryState().route}});const result=await h.service.applyCommand({callerId:command.operator.id,proposalId:command.proposal_id,command});
 assert.deepEqual(result.event.decision,command.command);
 const original=structuredClone(result.event);
 const later=createHarness({currentRecord:record({status:"parked",lockVersion:19,operatorDecisionNotes:"Later changed notes"}),activities:[{comment:encodeProposalEvent(original),createdAt:NOW,id:401,userRef:AUTOMATION_USER_REF,version:18}]});
 const history=await later.service.getHistory({callerId:command.operator.id,proposalId:command.proposal_id});
 assert.deepEqual(history.events.find(event=>event.event_id===original.event_id).decision,original.decision);
});

function longHistory(size, paged = false) {
  let length = size, version = 17, reads = 0;
  const activities = Array.from({ length: size + 1 }, (_, index) => ({
    userRef: AUTOMATION_USER_REF,
    comment: encodeProposalEvent({
      schema_version: 1, event_id: 'proposal-event:851:review-' + index,
      command_id: 'proposal-command:851:review-' + index, proposal_id: 'idea-851',
      record_version: 'version-17', event_type: 'triaged', status_before: 'captured', status_after: 'triaged',
      actor: { kind: 'operator', id: 'operator:review' }, receipt_refs: ['proposal-receipt:851:review-' + index],
      summary: 'Reviewed', occurred_at: new Date(Date.parse(NOW) + index * 1000).toISOString(),
    }),
  }));
  const service = createProposalWorkflowService({ openProjectClient: {
    async getIdea() { return version ? record({ lockVersion: version }) : null; },
    async getProposalAutomationUserRef() { return AUTOMATION_USER_REF; },
    async listProposalActivities({ offset, pageSize }) {
      reads++;
      const start = paged ? (offset - 1) * pageSize : 0;
      const items = activities.slice(start, paged ? Math.min(length, start + pageSize) : length);
      return { offset, pageSize: paged ? pageSize : length, total: length, items, count: items.length };
    },
  } });
  return { service, activities, reads: () => reads, append: () => length++, version: n => { version = n; } };
}

const historyInput = { callerId: 'console', proposalId: 'idea-851', snapshotPages: true };
for (const paged of [true, false]) test('History pages contain only visible events in order, provider paging ' + paged, async () => {
  const h = longHistory(251, paged);
  h.activities[0].userRef = '/api/v3/users/23';
  const snapshot = await h.service.getSnapshot(historyInput);
  const ids = [];
  let page = snapshot.history;
  for (const size of [100, 100, 50]) {
    assert.equal(page.events.length, size);
    ids.push(...page.events.map(event => event.event_id));
    if (size === 100) page = await h.service.getHistory({ ...historyInput, cursor: page.next_cursor });
  }
  assert.equal(page.next_cursor, null);
  assert.deepEqual(ids, Array.from({length:250}, (_, n) => 'proposal-event:851:review-' + (n+1)));
  assert.equal(h.reads(), paged ? 3 : 1);
  assert.equal(snapshot.projection.last_event_ref, ids.at(-1));
  const legacy = await h.service.getHistory({ ...historyInput, snapshotPages: false });
  assert.equal(legacy.next_cursor, 'activity-page:2');
  // Entry 0 is hidden. A legacy numeric cursor still points at the next
  // provider page when the provider supports paging.
  assert.equal(legacy.events.length, paged ? 99 : 100);
  const pages = [...legacy.events];
  let cursor = legacy.next_cursor;
  while (cursor) {
    const next = await h.service.getHistory({ ...historyInput, snapshotPages: false, cursor });
    pages.push(...next.events);
    cursor = next.next_cursor;
  }
  assert.deepEqual(pages.map(e => e.event_id), ids);
  assert.equal(h.reads(), (paged ? 3 : 1) + 3);
});

test('Continuations use the opened history, refresh observes new activity even with the same proposal version', async () => {
  const h = longHistory(100);
  const first = await h.service.getSnapshot(historyInput);
  assert.equal(first.history.next_cursor, null);
  h.append();
  const refreshed = (await h.service.getSnapshot(historyInput)).history;
  assert.equal(refreshed.record_version, first.history.record_version);
  const input = { ...historyInput, cursor: refreshed.next_cursor };
  assert.match(input.cursor, /^activity-page:2:[a-f0-9]{64}$/);
  await assert.rejects(h.service.getHistory({ ...input, callerId: 'another' }), { code: 'proposal_history_changed' });
  assert.equal((await h.service.getHistory(input)).events[0].event_id, 'proposal-event:851:review-100');
  h.version(18);
  await assert.rejects(h.service.getHistory(input), { code: 'proposal_history_changed' });
  h.version(0);
  await assert.rejects(h.service.getHistory(input), { code: 'proposal_not_found' });
});

test("Intake matches the applied event to its packet in one original read and rejects ambiguous or copied events",async()=>{
  const activities=[];
  const harness=createHarness({activities,currentRecord:readyRecord()});
  const request={callerId:"operator:workspace-owner",correlationId:"correlation:inspect",proposalId:"idea-851"};
  const applied=await harness.service.applyHandoff({...request,application:handoffApplication()});
  const service=harness.reopen();
  const start=harness.calls.length;
  const {projection,event}=await service.getIntakeEvidence(request);
  assert.equal(event.actor.id,applied.event.actor.id);
  assert.equal(event.occurred_at,applied.event.occurred_at);
  assert.equal(projection.handoff.target_record_ref,"openproject://work_packages/901");
  assert.equal(harness.calls.slice(start).filter(([op])=>op==="listProposalActivities").length,1);
  assert.equal(await service.handoffEvent(request.proposalId,applied.receipt.receipt_ref,"packet:different"),null);
  const original=activities.at(-1);
  const author=original.userRef;
  original.userRef="/api/v3/users/99999";
  assert.equal((await service.getIntakeEvidence(request)).event,null);
  original.userRef=author;
  const duplicate={...event,event_id:proposalEventId(request.proposalId,"another-application:applied")};
  activities.push({...original,id:302,comment:encodeProposalEvent(duplicate)});
  assert.equal((await service.getIntakeEvidence(request)).event,null);
});

test("Delivery Intake validates a prepared proposal before queuing and once more at the acceptance boundary",async()=>{
  const harness=createHarness({currentRecord:readyRecord()});
  const input={callerId:"operator:workspace-owner",application:handoffApplication(),proposalId:"idea-851"};
  const original=harness.storedRecord();
  const preview=await harness.service.describeHandoff(input);
  assert.equal(preview.version,"version-19");
  assert.equal(preview.sourceId,original.ideaId);
  assert.deepEqual(harness.storedRecord(),original);
  const actions=()=>harness.calls.filter(([name])=>name==="consumeAcceptedIdea").length;
  assert.equal(actions(),0);
  const stale={...input,application:{...input.application,source:{...input.application.source,record_version:"version-18"}}};
  await assert.rejects(harness.service.applyHandoff({...stale,intake:{beforeApply(){assert.fail("stale")}}}),{code:"proposal_version_stale"});
  let accepts=0;
  const applied=await harness.service.applyHandoff({...input,intake:{beforeApply(){assert.equal(actions(),0);accepts++}}});
  assert.equal(accepts,1);
  assert.equal(actions(),1);
  assert.equal(applied.receipt.target_record_ref,"openproject://work_packages/901");
  const recovered=await harness.service.applyHandoff({...input,intake:{recover:true,beforeApply(){}}});
  assert.equal(recovered.replayed,true);
  assert.equal(actions(),1);
});

test("Intake preserves the declined proposal and applies its resubmission only once", async (t) => {
  const { createIntakeReview } = await import("../src/delivery-ingress/intake-review.js");
  const { intakeRoutes } = await import("../src/delivery-ingress/intake-routes.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const harness = createHarness({ currentRecord: readyRecord() });
  const input = { callerId: "operator:workspace-owner", application: handoffApplication(), proposalId: "idea-851" };
  const routes = intakeRoutes({ proposalWorkflowService: harness.service });
  const writes = () => harness.calls.filter(([name]) => name === "consumeAcceptedIdea").length;
  const root = mkdtempSync(tmpdir() + "/intake-proposal-");
  const queue = createIntakeReview({ root, routes });
  t.after(() => {
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sender = { callerId: input.callerId, actor: "operator:sender", correlationId: "submit" };
  const reviewer = { ...sender, actor: "operator:reviewer", correlationId: "review" };
  const first = await queue.submit("proposal", input, sender);
  const reason = "Deferred until the next quarter";
  await queue.decide({ id: first.id, action: "decline", reason }, reviewer);
  const next = await queue.submit("proposal", input, sender, first.id);
  assert.notEqual(first.id, next.id);
  assert.equal(writes(), 0);
  const command = { id: next.id, action: "accept" };
  const result = await queue.decide(command, reviewer);
  assert.equal(result.target_ref, "openproject://work_packages/901");
  assert.ok(result.receipt_ref);
  assert.equal(result.sender, sender.actor);
  assert.equal(result.reviewer, reviewer.actor);
  assert.deepEqual(await queue.decide(command, reviewer), result);
  assert.equal(writes(), 1);
  const decisions = await queue.list(new URLSearchParams("view=decided"), reviewer);
  assert.equal(decisions.rows.find((row) => row.id === first.id).reason, reason);
});
