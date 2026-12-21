import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { mkdtemp } from "../test-fixtures/temporary-directory.js";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createDeliveryArtWorkSessionController,
  deliveryArtWorkContractProjection,
} from "../src/delivery-art/work-session-controller.js";
import { createDeliveryArtWorkSessionService } from "../src/delivery-art/work-session-service.js";
import { reviewedOperatingVerification } from "../src/delivery-art/reviewed-operating-verifier.js";
import { createDeliveryArtSourceRealizationService, DELIVERY_SOURCE_REALIZATION_RECORD } from "../src/delivery-art/source-realization.js";
import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { createArchitectureSessionImpactReader } from "../src/delivery-art/architecture-session-impact.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Readable } from "node:stream";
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
  pendingArchitectureExecutionPrerequisite,
  pendingArchitectureHumanGate,
  validateDeliveryArtWorkSessionArchitectureSupersessionReceipt,
  validateDeliveryArtWorkSession,
  validateDeliveryArtWorkSessionDecision,
  validateDeliveryArtWorkSessionRecoveryReceipt,
} from "../src/delivery-art/work-session.js";
import { validateDeliveryArtLifecyclePlan } from "../src/delivery-art/lifecycle.js";
import {
  validateDeliveryArtWorkSessionCleanupReceipt,
  validateDeliveryArtWorkSessionResourceManifest,
} from "../src/delivery-art/work-session-resource-retirement.js";
import { artifactContentDigest } from "../src/delivery-art/contracts.js";
import {
  createDeliveryArtWorkSessionStore,
  deliveryArtWorkStateRoot,
  DeliveryArtWorkSessionStoreError,
} from "../src/delivery-art/work-session-store.js";
import {
  createDeliveryArtArchitectureCutoverGuard,
} from "../src/delivery-art/work-session-runtime.js";

function continuation(workItemId = "work-item-963", status = "in-progress") {
  const id = Number.parseInt(workItemId.slice("work-item-".length), 10);
  return {
    delivery_id: "delivery-958",
    work_item_id: workItemId,
    continuation_context: {
      target_item: {
        blocked: false,
        dependency_blocked: false,
        id,
        owner_repo: "operator-orchestration-service",
        status,
        target_pi: "PI-2026-03",
      },
    },
  };
}

function acceptedDecision(workItemIds = ["work-item-963"]) {
  return {
    schema_version: 1,
    artifact_type: "delivery_art_work_session_decision",
    work_item_id: workItemIds[0],
    covered_work_item_ids: workItemIds,
    caller_id: "governance-operations-console",
    operator: {
      id: "operator:workspace-owner",
      decision_source: "operator",
    },
    landing_unit: {
      id: "delivery-958-work-item-963",
      decision: "child_isolated_landing_unit",
      split_reason: "OOS implementation and rollback are isolated from the contract owners.",
      base_ref: "origin/main",
      branch: "feature/963-resumable-delivery-art-work-lifecycle",
      rollback_boundary: "Revert the OOS source PR without changing ART or WGCF authority.",
    },
    architecture: {
      required: false,
      artifact_location: null,
    },
    human_gate_work_item_ids: {
      security_acceptance: ["work-item-962"],
    },
  };
}

function dependencyBlockedContinuation(
  workItemId,
  dependencyIds,
  { explicitlyBlocked = false, includeDependencyContext = true } = {},
) {
  const value = continuation(workItemId);
  value.continuation_context.target_item.blocked = explicitlyBlocked;
  value.continuation_context.target_item.dependency_blocked = true;
  if (includeDependencyContext) {
    value.continuation_context.dependency_context = {
      unresolved_dependencies: dependencyIds.map((id) => ({ id })),
    };
  }
  return value;
}

function architectureBoundDecision(workItemIds) {
  const decision = acceptedDecision(workItemIds);
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  return decision;
}

function architecturePacket(
  digestCharacter,
  workItemIds = ["work-item-963"],
  { schemaVersion = 6 } = {},
) {
  const digest = `sha256:${digestCharacter.repeat(64)}`;
  return {
    schema_version: schemaVersion,
    artifact_type: "delivery_art_architecture_packet",
    artifact_id: "architecture-packet:delivery-958-v1",
    delivery_id: "delivery-958",
    covered_work_item_ids: workItemIds,
    decision: {
      status: "architecture-ready",
      rationale: `architecture-design-${digestCharacter}`,
    },
    custody: {
      state: "durable",
      uri: `wgcf://artifacts/delivery-art/sha256/${digest.slice("sha256:".length)}`,
    },
    integrity: { content_digest: digest },
    architecture: {
      descendant_owner_map: workItemIds.map((workItemId) => ({
        work_item_id: workItemId,
        owner_repo: "operator-orchestration-service",
      })),
      landing_units: [
        {
          id: "delivery-958-work-item-963",
          covered_work_item_ids: workItemIds,
          owner_repo: "operator-orchestration-service",
          source_backed: digestCharacter !== "b",
        },
      ],
      work_item_execution_plan: workItemIds.map((workItemId) => ({
        work_item_id: workItemId,
        start_after_work_item_ids: [],
        close_after_work_item_ids: [],
      })),
      required_human_gates: [],
    },
  };
}

function durableMergeReadyPacket(session, pullRequest) {
  const packet = {
    schema_version: 2,
    artifact_type: "art_review_packet",
    artifact_id: `review-packet:${session.delivery_id}:${session.landing_unit_id}`,
    delivery_id: session.delivery_id,
    covered_work_item_ids: [...session.covered_work_item_ids],
    operator: structuredClone(session.operator),
    landing_unit: {
      decision: session.landing_unit.decision,
      evidence_kind: "open_pr",
      rollback_boundary: session.landing_unit.rollback_boundary,
      repos: [{
        repo_name: session.owner_repo,
        branch: session.landing_unit.branch,
        base_ref: session.landing_unit.base_ref,
        pr_url: pullRequest.url,
        head_commit: pullRequest.head_commit,
        merge_commit: null,
      }],
    },
    evidence: {},
    acceptance_mapping: [],
    exceptions: [],
    status: "merge-ready",
    finalized_at: null,
    readiness: {
      evaluated_at: "2026-10-03T00:00:00.000Z",
      level: "merge-ready",
      receipt_refs: [],
      subject_digest: null,
    },
    integrity: { content_digest: null },
    custody: {
      state: "durable",
      backend: "wgcf-artifact-registry",
      uri: null,
    },
  };
  packet.integrity.content_digest = artifactContentDigest(packet);
  packet.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${packet.integrity.content_digest.slice("sha256:".length)}`;
  return packet;
}

function createStore(root) {
  return createDeliveryArtWorkSessionStore({
    root,
    validateArchitectureSupersessionReceipt:
      validateDeliveryArtWorkSessionArchitectureSupersessionReceipt,
    validateCleanupReceipt: validateDeliveryArtWorkSessionCleanupReceipt,
    validateDecision: validateDeliveryArtWorkSessionDecision,
    validateRecoveryReceipt: validateDeliveryArtWorkSessionRecoveryReceipt,
    validateResourceManifest: validateDeliveryArtWorkSessionResourceManifest,
    validateSession: validateDeliveryArtWorkSession,
  });
}

function createHarness(
  root,
  {
    architectureArtifact = null,
    covered = ["work-item-963"],
    closeOutcomes = [],
    continuationByWorkItemId = {},
    configuredPathError = null,
    configuredPathSource = null,
    gateStatuses = {},
    ownedResource = false,
    repositoryAdmission = { state: "ready" },
    repositoryAdmissionBarrier = null,
    retirementActive = false,
    retirementPreparationFailures = 0,
    retirementFailures = 0,
    beforeWorkStartEvaluation = null,
  } = {},
) {
  const store = createStore(root);
  let repoRoot = null;
  let targetStatus = "in-progress";
  const targetStatuses = new Map(covered.map((workItemId) => [workItemId, targetStatus]));
  const pendingCloseOutcomes = closeOutcomes.map((entry) => structuredClone(entry));
  let closeCalls = 0;
  let continuationReads = 0;
  let configuredPathReads = 0;
  let configuredPathRequirements = null;
  const resolveBaseCalls = [];
  let ownedWorktreeCreates = 0;
  let currentRepositoryAdmission = structuredClone(repositoryAdmission);
  let resourceRetired = false;
  let pullRequest = {
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  };
  let remainingRetirementFailures = retirementFailures;
  let remainingPreparationFailures = retirementPreparationFailures;
  let retirementExecutionPrepared = false;
  let currentArchitectureArtifact = architectureArtifact
    ? structuredClone(architectureArtifact)
    : null;
  let sourceArchitectureArtifact = architectureArtifact
    ? structuredClone(architectureArtifact)
    : null;
  let pristineSource = {
    base_commit_available: true,
    changed_files: [],
    local_branch_head: "a".repeat(40),
    pristine: true,
    pull_request: { state: "missing" },
    reasons: [],
    remote_branch_head: null,
    worktree_head: "a".repeat(40),
    worktree_present: false,
  };
  let projection = {
    complete: false,
    gate: "source-work",
    next_action: null,
    state: "source-work-required",
    summary: "Source implementation remains a human-owned gate.",
  };
  let facts = { source: "pushed" };
  let operatingVerification = null;
  let lifecycleEvidence = null;
  const lifecycleController = {
    async inspect(plan) {
      assert.equal(
        plan.lifecycle_id,
        `lifecycle:${plan.delivery_id}-${plan.landing_unit.id}`,
      );
      const { review: _review, ...lifecyclePullRequest } = pullRequest;
      return {
        facts: structuredClone(facts),
        paths: plan.artifacts,
        plan,
        projection,
        ...(lifecycleEvidence ? { artifacts: { evidence: lifecycleEvidence } } : {}),
        ...(operatingVerification ? { operating_verification: operatingVerification } : {}),
        pull_request: structuredClone(lifecyclePullRequest),
        source: {
          base_commit: "a".repeat(40),
          branch: "feature/963-resumable-delivery-art-work-lifecycle",
          changed_files: ["src/delivery-art/work-session-controller.js"],
          head_commit: "a".repeat(40),
          state: "pushed",
        },
      };
    },
    async reconcile(plan) {
      return this.inspect(plan);
    },
  };
  const artifactAdapter = {
    async currentArchitecture() {
      return structuredClone(currentArchitectureArtifact);
    },
    async draftWorkStart({ input } = {}) {
      return {
        artifact_type: "delivery_art_work_start_record",
        architecture: input?.architecture?.required
          ? {
              packet_digest: input.architecture.reference.digest,
              packet_ref: input.architecture.reference.uri,
              readiness: "architecture-ready",
              required: true,
            }
          : {
              packet_digest: null,
              packet_ref: null,
              readiness: "not-required",
              required: false,
            },
        custody: { state: "local-draft" },
        readiness: { level: "draft" },
      };
    },
    async evaluateWorkStart({ artifact }) {
      await beforeWorkStartEvaluation?.();
      return {
        ...artifact,
        custody: { state: "durable" },
        readiness: { level: "implementation-ready" },
      };
    },
    async persistArchitecture({ artifact }) {
      return artifact;
    },
    async statuses(ids) {
      assert.ok(!ids.includes("work-item-970"), "cleanup must work in an installation without historical ART items");
      return ids.map((id) => gateStatuses[id] ?? "done");
    },
  };
  const sourceAdapter = {
    async inspectSourceCredentialBinding() {
      return { repository: "mfshaf7/operator-orchestration-service", repository_id: 123, installation_id: 456, human_reviewer_id: "mfshaf7", rotate_before_expiry_seconds: 300 };
    },
    async ensureOwnedWorktree() {
      ownedWorktreeCreates += 1;
      repoRoot = "/tmp/reconstructed-oos-worktree";
      const provenance = ownedResource ? "session-created" : "ambiguous";
      const retention = ownedResource
        ? "retire-on-terminal-close"
        : "policy-retained";
      const ownershipMarker =
        "work-session:delivery-958:delivery-958-work-item-963";
      return {
        path: repoRoot,
        resources: [
          {
            resource_id: "resource:worktree:operator-orchestration-service",
            resource_type: "git-worktree",
            ownership_provenance: provenance,
            retention_class: retention,
            outcome: "pending",
            locator: {
              kind: "worktree",
              repo: "operator-orchestration-service",
              workspace_relative_path: ".worktrees/delivery-958-work-item-963/operator-orchestration-service",
              expected_head_commit: "a".repeat(40),
              ownership_marker: ownershipMarker,
            },
            last_error: null,
          },
          {
            resource_id: "resource:local-branch:operator-orchestration-service",
            resource_type: "git-local-branch",
            ownership_provenance: provenance,
            retention_class: retention,
            outcome: "pending",
            locator: {
              kind: "local-branch",
              repo: "operator-orchestration-service",
              branch: "feature/963-resumable-delivery-art-work-lifecycle",
              base_ref: "origin/main",
              expected_head_commit: "a".repeat(40),
              ownership_marker: ownershipMarker,
            },
            last_error: null,
          },
          {
            resource_id: "resource:remote-branch:operator-orchestration-service",
            resource_type: "git-remote-branch",
            ownership_provenance: provenance,
            retention_class: retention,
            outcome: "pending",
            locator: {
              kind: "remote-branch",
              repo: "operator-orchestration-service",
              remote: "origin",
              branch: "feature/963-resumable-delivery-art-work-lifecycle",
              expected_head_commit: "a".repeat(40),
              pull_request_ref: `pending:${ownershipMarker}`,
              ownership_marker: ownershipMarker,
            },
            last_error: null,
          },
        ],
      };
    },
    async ensureWorktree() {
      repoRoot = "/tmp/reconstructed-oos-worktree";
      return repoRoot;
    },
    async inspectPullRequest() {
      return structuredClone(pullRequest);
    },
    async inspectPristineSession() {
      return structuredClone(pristineSource);
    },
    async inspectConfiguredPath(session, requirements = {}) {
      configuredPathReads += 1;
      configuredPathRequirements = structuredClone(requirements);
      assert.deepEqual(
        [...(requirements.requiredEvidenceKinds ?? [])].sort(),
        ["tests", "validations"],
      );
      if (configuredPathError) {
        throw Object.assign(
          new Error(configuredPathError.message),
          { code: configuredPathError.code },
        );
      }
      const ready = {
        base: {
          fetched_commit: "a".repeat(40),
          ref: session.landing_unit.base_ref,
          remote_commit: "a".repeat(40),
          state: "ready",
        },
        branch: {
          local_commit: null,
          name: session.landing_unit.branch,
          remote_commit: null,
          state: "available",
          worktree_present: false,
        },
        identity: {
          agent_identity_id: "agent:gary",
          human_reviewer_id: "mfshaf7",
          state: "ready",
        },
        owner_repo: {
          changed_files: [],
          name: session.owner_repo,
          state: "clean",
        },
        provider: { state: "ready" },
        runtime: {
          credential_ref: "env://AGENT_GARY_SOURCE_TOKEN",
          profile_id: "accepted-idea-delivery",
          secret_values_embedded: false,
        },
      };
      return configuredPathSource
        ? structuredClone({ ...ready, ...configuredPathSource })
        : ready;
    },
    async inspectRepositoryAdmission(session) {
      if (repositoryAdmissionBarrier) {
        await repositoryAdmissionBarrier();
      }
      return {
        owner_repo: session.owner_repo,
        ...structuredClone(currentRepositoryAdmission),
      };
    },
    async inspectResourceOwnership(session) {
      return this.ensureOwnedWorktree(session);
    },
    async mergePullRequest(_session, expectedPullRequest) {
      assert.equal(expectedPullRequest.url, pullRequest.url);
      assert.equal(expectedPullRequest.head_commit, pullRequest.head_commit);
      pullRequest = {
        ...pullRequest,
        merge_commit: "b".repeat(40),
        state: "merged",
      };
      projection = {
        complete: false,
        gate: null,
        next_action: "draft-finalization",
        state: "finalization-draft-required",
        summary: "Merged source is ready for finalization authoring.",
      };
      return structuredClone(pullRequest);
    },
    async planResourceRetirement({ manifest }) {
      assert.equal(retirementExecutionPrepared, true);
      return manifest.resources.map((resource) => ({
        ...resource,
        last_error: null,
        outcome: ownedResource
          ? resourceRetired
            ? "removed"
            : "eligible"
          : "retained",
      }));
    },
    async readArtifact() {
      if (!sourceArchitectureArtifact) {
        throw new Error("architecture is not required in this harness");
      }
      return structuredClone(sourceArchitectureArtifact);
    },
    async prepareResourceRetirementExecution() {
      if (remainingPreparationFailures > 0) {
        remainingPreparationFailures -= 1;
        throw new Error("simulated cleanup execution handoff failure");
      }
      retirementExecutionPrepared = true;
    },
    async resolveBase(input) {
      resolveBaseCalls.push(structuredClone(input));
      pristineSource = { ...pristineSource, base_commit_available: true };
      return {
        commit: input.ownerRepo === "workspace-governance"
          ? "b".repeat(40)
          : "a".repeat(40),
      };
    },
    async resolveWorktree() {
      return repoRoot;
    },
    async retireResource() {
      if (remainingRetirementFailures > 0) {
        remainingRetirementFailures -= 1;
        throw new Error("simulated resource deletion failure");
      }
      resourceRetired = true;
    },
    async retirePristineSession() {
      if (!pristineSource.pristine) {
        throw new Error("session is not pristine");
      }
      return {
        outcomes: [
          { resource_type: "git-worktree", outcome: "retained" },
          { resource_type: "git-local-branch", outcome: "retained" },
          { resource_type: "git-remote-branch", outcome: "absent" },
        ],
        proof: structuredClone(pristineSource),
      };
    },
  };
  const contextAdapter = {
    async continuation(workItemId) {
      continuationReads += 1;
      return structuredClone(
        continuationByWorkItemId[workItemId] ??
          continuation(workItemId, targetStatuses.get(workItemId) ?? targetStatus),
      );
    },
  };
  const closeAdapter = {
    async followUp({ deliveryId }) {
      return {
        initiative_disposition: {
          delivery_id: deliveryId,
          disposition: "retained-open-work",
        },
        next_action: {
          authority: "workspace-delivery-art",
          code: "initiative-work-remains",
          command: `npm run art -- initiative closeout-readiness ${deliveryId} --json`,
          reason: "Initiative work remains after this Landing Unit.",
        },
      };
    },
    async close() {
      closeCalls += 1;
      const outcome = pendingCloseOutcomes.shift() ?? {
        closeout: {
          completed: covered.map((workItemId) => ({
            status: "done",
            work_item_id: workItemId,
          })),
          covered_work_item_ids: [...covered],
          failed: [],
          parent_closeouts: [],
          skipped_work_items: [],
          state: "complete",
        },
        complete: true,
      };
      for (const completed of outcome.closeout?.completed ?? []) {
        targetStatuses.set(completed.work_item_id, completed.status ?? "done");
      }
      return structuredClone(outcome);
    },
  };
  const controller = createDeliveryArtWorkSessionController({
    artifactAdapter,
    closeAdapter,
    contextAdapter,
    lifecycleController,
    resourceRetirementCapability: retirementActive
      ? { normal_path: true, state: "implemented" }
      : null,
    sourceAdapter,
    store,
  });
  return {
    controller,
    closeCalls() {
      return closeCalls;
    },
    continuationReads() {
      return continuationReads;
    },
    configuredPathReads() {
      return configuredPathReads;
    },
    configuredPathRequirements() {
      return structuredClone(configuredPathRequirements);
    },
    ownedWorktreeCreates() {
      return ownedWorktreeCreates;
    },
    sourceAdapter,
    resolveBaseCalls() {
      return structuredClone(resolveBaseCalls);
    },
    relocate(value) {
      repoRoot = value;
    },
    setPullRequest(value) {
      pullRequest = structuredClone(value);
    },
    setReconcile(value) {
      lifecycleController.reconcile = value;
    },
    setPrepareAgentSource(value) {
      sourceAdapter.prepareAgentSource = value;
    },
    setProjection(value) {
      projection = value;
      if (value.gate === "art-closeout") {
        const session = store.readByAlias(covered[0]);
        const reviewPacket = {
          status: "finalized",
          artifact_type: "art_review_packet",
          delivery_id: session.delivery_id,
          covered_work_item_ids: session.covered_work_item_ids,
          operator: structuredClone(session.operator),
          landing_unit: {
            decision: session.landing_unit.decision,
            evidence_kind: "merged_pr",
            rollback_boundary: session.landing_unit.rollback_boundary,
            repos: [
              {
                repo_name: session.owner_repo,
                branch: session.landing_unit.branch,
                base_ref: session.landing_unit.base_ref,
                pr_url: pullRequest.url,
                head_commit: pullRequest.head_commit,
                merge_commit: pullRequest.merge_commit,
              },
            ],
          },
          integrity: { content_digest: null },
          custody: {
            state: "durable",
            backend: "wgcf-artifact-registry",
            uri: null,
          },
        };
        reviewPacket.integrity.content_digest = artifactContentDigest(reviewPacket);
        reviewPacket.custody.uri =
          `wgcf://artifacts/delivery-art/sha256/${reviewPacket.integrity.content_digest.slice("sha256:".length)}`;
        store.writeArtifact(
          session,
          session.artifacts.review_packet_file,
          reviewPacket,
        );
      }
    },
    setRepositoryAdmission(value) {
      currentRepositoryAdmission = structuredClone(value);
    },
    setGateStatus(workItemId, status) {
      gateStatuses[workItemId] = status;
    },
    setCurrentArchitecture(value) {
      currentArchitectureArtifact = structuredClone(value);
    },
    setFacts(value) {
      facts = structuredClone(value);
    },
    setLifecycleEvidence(value) {
      lifecycleEvidence = structuredClone(value);
    },
    setOperatingVerification(value) {
      operatingVerification = structuredClone(value);
    },
    setSourceArchitecture(value) {
      sourceArchitectureArtifact = structuredClone(value);
    },
    setPristineSource(value) {
      pristineSource = { ...pristineSource, ...structuredClone(value) };
    },
    store,
    workItemIds: covered,
  };
}

test("decision drafts stop before source work and accepted decisions are explicit", () => {
  const draft = createDeliveryArtWorkSessionDecisionDraft({
    continuation: continuation(),
  });
  assert.equal(
    validateDeliveryArtWorkSessionDecision(draft, { allowIncomplete: true }).valid,
    true,
  );
  assert.equal(validateDeliveryArtWorkSessionDecision(draft).valid, false);
  assert.match(draft.landing_unit.split_reason, /^REQUIRED:/);
  assert.equal(draft.architecture.required, null);
  assert.equal(validateDeliveryArtWorkSessionDecision(acceptedDecision()).valid, true);
});

test("invalid decision diagnostics remain explanatory when validation uses JSON pointers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-invalid-decision-"));
  const harness = createHarness(root);
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: "/tmp/architecture.json",
  };

  const result = await harness.controller.preflight("963", { decision });
  const blocker = result.configured_path.blockers.find((entry) =>
    entry.code === "landing-unit-decision-invalid");
  assert.match(blocker.reason, /^The Landing Unit decision is invalid:/);
  assert.match(blocker.reason, /\/architecture/);
});

test("configured-path preflight is read-only, deterministic, and reused by work start", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-preflight-ready-"));
  const harness = createHarness(root);

  const missingDecision = await harness.controller.preflight("963");
  assert.equal(missingDecision.state, "blocked");
  assert.equal(missingDecision.configured_path.ready, false);
  assert.equal(
    missingDecision.configured_path.blockers[0].code,
    "landing-unit-decision-required",
  );
  await assert.rejects(stat(harness.store.decisionPath("work-item-963")), { code: "ENOENT" });
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  assert.equal(harness.configuredPathReads(), 0);

  const first = await harness.controller.preflight("963", {
    decision: acceptedDecision(),
  });
  const replay = await harness.controller.preflight("963", {
    decision: acceptedDecision(),
  });
  assert.deepEqual(replay.configured_path, first.configured_path);
  assert.equal(first.state, "implementation-ready");
  assert.equal(first.configured_path.ready, true);
  assert.equal(first.configured_path.source.runtime.secret_values_embedded, false);
  assert.equal(first.configured_path.next_action.code, "work-session-start-ready");
  assert.equal(harness.store.readByAlias("work-item-963"), null);

  const started = await harness.controller.start("963", {
    decision: acceptedDecision(),
  });
  assert.equal(started.state, "implementation-ready");
  assert.equal(harness.configuredPathReads(), 3);
  const active = await harness.controller.preflight("963", {
    decision: acceptedDecision(),
  });
  assert.equal(active.state, started.state);
  assert.equal(active.session_id, started.session_id);
  assert.equal(harness.configuredPathReads(), 3);
});

test("configured-path preflight blocks known terminal narrative defects before source inspection", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-preflight-narrative-"));
  const current = continuation();
  current.continuation_context.target_item.completion_narrative_contract_satisfied = false;
  current.continuation_context.target_item.completion_narrative_contract_issues = [
    "Narrative headings: Why This Matters Now",
  ];
  current.continuation_context.target_item.record_ref =
    "openproject://work_packages/963";
  const harness = createHarness(root, {
    continuationByWorkItemId: { "work-item-963": current },
  });

  const result = await harness.controller.preflight("963", {
    decision: acceptedDecision(),
  });

  assert.equal(result.state, "blocked");
  assert.equal(result.configured_path.ready, false);
  assert.equal(
    result.configured_path.blockers[0].code,
    "completion-narrative-repair-required",
  );
  assert.deepEqual(
    result.configured_path.work_contract.completion_narrative.blockers,
    [{
      issues: ["Narrative headings: Why This Matters Now"],
      work_item_id: "work-item-963",
    }],
  );
  assert.equal(harness.configuredPathReads(), 0);
});

test("configured path and active status expose architecture fidelity obligations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-contract-fidelity-"));
  const architecture = architecturePacket("a");
  architecture.conformance_plan = {
    required: true,
    cases: [{
      id: "case:work-session-real-git",
      applies_to_work_item_ids: ["work-item-963"],
      evidence_owner_landing_unit_id: "delivery-958-work-item-963",
      expected_outcome: "Real Git history proves the work-session source transition.",
      fidelity: "real-git",
      target_readiness: "merge-ready",
    }],
  };
  const harness = createHarness(root, { architectureArtifact: architecture });
  const decision = architectureBoundDecision(["work-item-963"]);

  const preflight = await harness.controller.preflight("963", { decision });
  assert.deepEqual(
    preflight.configured_path.work_contract.conformance.evidence_owner_cases,
    [{
      applies_to_work_item_ids: ["work-item-963"],
      evidence_owner_landing_unit_id: "delivery-958-work-item-963",
      expected_outcome:
        "Real Git history proves the work-session source transition.",
      fidelity: "real-git",
      id: "case:work-session-real-git",
      target_readiness: "merge-ready",
    }],
  );

  const started = await harness.controller.start("963", { decision });
  assert.equal(started.state, "implementation-ready");
  assert.equal(
    started.work_contract.conformance.evidence_owner_cases[0].fidelity,
    "real-git",
  );
});

test("configured-path preflight checks only pre-merge cases on the accepted base", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-profile-phase-"));
  const architecture = architecturePacket("a");
  architecture.conformance_plan = {
    required: true,
    cases: [
      {
        id: "case:work-session-real-git",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-963",
        expected_outcome: "Real Git history proves the source transition.",
        fidelity: "real-git",
        target_readiness: "merge-ready",
      },
      {
        id: "case:work-session-live-backend",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-963",
        expected_outcome: "The merged verifier proves operating behavior.",
        fidelity: "live-backend",
        target_readiness: "operating-ready",
      },
    ],
  };
  const harness = createHarness(root, { architectureArtifact: architecture });

  const result = await harness.controller.preflight("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  assert.equal(result.configured_path.ready, true);
  assert.deepEqual(
    harness.configuredPathRequirements().conformanceCases.map((entry) => entry.id),
    ["case:work-session-real-git"],
  );
  assert.deepEqual(
    result.configured_path.work_contract.conformance.evidence_owner_cases.map(
      (entry) => entry.id,
    ),
    ["case:work-session-real-git", "case:work-session-live-backend"],
  );
  assert.equal(harness.ownedWorktreeCreates(), 0);
});

test("configured-path preflight blocks incomplete base-owned evidence before source work", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-profile-incomplete-"));
  const architecture = architecturePacket("a");
  architecture.conformance_plan = {
    required: true,
    cases: [{
      id: "case:work-session-filesystem",
      applies_to_work_item_ids: ["work-item-963"],
      evidence_owner_landing_unit_id: "delivery-958-work-item-963",
      expected_outcome: "Filesystem behavior is proven before merge readiness.",
      fidelity: "filesystem",
      target_readiness: "merge-ready",
    }],
  };
  const harness = createHarness(root, {
    architectureArtifact: architecture,
    configuredPathError: {
      code: "delivery_art_evidence_profile_incomplete",
      message: "The owner evidence profile does not cover every required conformance fidelity.",
    },
  });

  const result = await harness.controller.preflight("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  assert.equal(result.state, "blocked");
  assert.equal(result.configured_path.ready, false);
  assert.equal(
    result.configured_path.blockers[0].code,
    "delivery_art_evidence_profile_incomplete",
  );
  assert.equal(result.configured_path.blockers[0].authority, "operator-orchestration-service");
  assert.equal(harness.ownedWorktreeCreates(), 0);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("work contract derives operating readiness from applicable conformance cases", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-contract-readiness-"));
  const architecture = architecturePacket("a");
  architecture.conformance_plan = {
    required: true,
    cases: [
      {
        id: "case:work-session-real-git",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-963",
        expected_outcome: "Real Git history proves the source transition.",
        fidelity: "real-git",
        target_readiness: "merge-ready",
      },
      {
        id: "case:work-session-runtime",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-963",
        expected_outcome: "The approved revision is operating ready.",
        fidelity: "sandbox-runtime",
        target_readiness: "operating-ready",
      },
    ],
  };
  const harness = createHarness(root, { architectureArtifact: architecture });

  const preflight = await harness.controller.preflight("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  assert.equal(
    preflight.configured_path.work_contract.conformance.target_readiness,
    "operating-ready",
  );
});

test("v5 work contract separates outcome scope from evidence-owner obligations", () => {
  const architecture = {
    schema_version: 5,
    conformance_plan: {
      required: true,
      cases: [
        {
          id: "case:owned-merge",
          applies_to_work_item_ids: ["work-item-900", "work-item-963"],
          evidence_owner_landing_unit_id: "delivery-958-work-item-963",
          expected_outcome: "The source contract is merge ready.",
          fidelity: "filesystem",
          target_readiness: "merge-ready",
        },
        {
          id: "case:owned-operating",
          applies_to_work_item_ids: ["work-item-900", "work-item-963"],
          evidence_owner_landing_unit_id: "delivery-958-work-item-963",
          expected_outcome: "The owned runtime contract is operating ready.",
          fidelity: "sandbox-runtime",
          target_readiness: "operating-ready",
        },
        {
          id: "case:external-owner",
          applies_to_work_item_ids: ["work-item-963"],
          evidence_owner_landing_unit_id: "delivery-958-work-item-964",
          expected_outcome: "Another Landing Unit owns this applicable proof.",
          fidelity: "governed-runtime",
          target_readiness: "operating-ready",
        },
      ],
    },
  };

  const contract = deliveryArtWorkContractProjection({
    architecture,
    contexts: [continuation()],
    coveredWorkItemIds: ["work-item-963"],
    landingUnitId: "delivery-958-work-item-963",
  });

  assert.equal(contract.schema_version, 2);
  assert.equal(contract.conformance.target_readiness, "operating-ready");
  assert.deepEqual(
    contract.conformance.evidence_owner_cases.map((entry) => entry.id),
    ["case:owned-merge", "case:owned-operating"],
  );
  assert.deepEqual(
    contract.conformance.outcome_cases.map((entry) => entry.id),
    ["case:external-owner", "case:owned-merge", "case:owned-operating"],
  );
});

test("v5 work contract exposes outcomes before a Landing Unit decision without assigning evidence", () => {
  const architecture = architecturePacket("a");
  architecture.conformance_plan = {
    required: true,
    cases: [
      {
        id: "case:prospective-merge",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-963",
        expected_outcome: "The prospective source contract is merge ready.",
        fidelity: "real-git",
        target_readiness: "merge-ready",
      },
      {
        id: "case:prospective-operating",
        applies_to_work_item_ids: ["work-item-963"],
        evidence_owner_landing_unit_id: "delivery-958-work-item-964",
        expected_outcome: "A later Landing Unit owns operating readiness.",
        fidelity: "governed-runtime",
        target_readiness: "operating-ready",
      },
    ],
  };
  const contract = deliveryArtWorkContractProjection({
    architecture,
    contexts: [continuation()],
    coveredWorkItemIds: ["work-item-963"],
    landingUnitId: null,
  });

  assert.equal(contract.schema_version, 2);
  assert.deepEqual(contract.conformance.evidence_owner_cases, []);
  assert.deepEqual(
    contract.conformance.outcome_cases.map((entry) => entry.id),
    ["case:prospective-merge", "case:prospective-operating"],
  );
  assert.equal(contract.conformance.target_readiness, "operating-ready");
});

test("configured-path blockers expose exact authority and remediation without source mutation", async () => {
  const cases = [
    {
      code: "source-base-refresh-required",
      authority: "operator-orchestration-service",
      source: {
        base: {
          fetched_commit: "a".repeat(40),
          ref: "origin/main",
          remote_commit: "b".repeat(40),
          state: "stale",
        },
      },
    },
    {
      code: "source-branch-unavailable",
      authority: "operator-orchestration-service",
      source: {
        branch: {
          local_commit: "a".repeat(40),
          name: "feature/963-resumable-delivery-art-work-lifecycle",
          remote_commit: null,
          state: "occupied",
          worktree_present: true,
        },
      },
    },
    {
      code: "owner-repo-cleanup-required",
      authority: "operator-orchestration-service",
      source: {
        owner_repo: {
          changed_files: ["unrelated.txt"],
          name: "operator-orchestration-service",
          state: "dirty",
        },
      },
    },
    {
      code: "agent-source-credential-required",
      authority: "platform-engineering",
      source: {
        identity: {
          agent_identity_id: "agent:gary",
          human_reviewer_id: "mfshaf7",
          state: "credential-required",
        },
      },
    },
    {
      code: "source-provider-capability-required",
      authority: "platform-engineering",
      source: { provider: { state: "unavailable" } },
    },
    {
      code: "agent_source_repository_projection_mismatch",
      authority: "platform-engineering",
      source: {
        admission: {
          owner_repo: "operator-orchestration-service",
          reason: "The active owner projection does not match Platform authority.",
          reason_code: "agent_source_repository_projection_mismatch",
          state: "blocked",
        },
      },
    },
  ];

  for (const [index, scenario] of cases.entries()) {
    const root = await mkdtemp(path.join(tmpdir(), `oos-work-preflight-blocked-${index}-`));
    const harness = createHarness(root, {
      configuredPathSource: scenario.source,
    });
    const result = await harness.controller.start("963", {
      decision: acceptedDecision(),
    });
    const blocker = result.configured_path.blockers.find((entry) =>
      entry.code === scenario.code);
    assert.equal(result.state, "blocked", scenario.code);
    assert.equal(blocker.authority, scenario.authority, scenario.code);
    assert.equal(blocker.next_action.code, scenario.code, scenario.code);
    assert.equal(Object.keys(blocker.next_action.inputs).length > 0, true);
    assert.equal(harness.store.readByAlias("work-item-963"), null);
    await assert.rejects(stat(harness.store.decisionPath("work-item-963")), { code: "ENOENT" });
  }
});

test("Agent source projection replaces manual publication with one bounded continue action", () => {
  const common = {
    artifactPaths: {},
    pendingArchitectureGate: null,
    pendingArchitecturePrerequisite: null,
    securityStatuses: [],
    workItemId: "work-item-1137",
  };
  const context = {
    agent_source: { state: "ready" },
    projection: {
      complete: false,
      gate: "source-work",
      next_action: null,
      summary: "Source work is not pushed.",
    },
    repo_root: "/workspace/operator-orchestration-service",
    session: { owner_repo: "operator-orchestration-service" },
    source: {
      changed_files: ["src/delivery-art/agent-source-identity.js"],
      state: "unpushed",
    },
  };
  const ready = deliveryArtWorkNextAction({ ...common, context });
  assert.equal(ready.code, "agent-source-publish-required");
  assert.equal(ready.authority, "operator-orchestration-service");
  assert.equal(ready.command, "npm run art -- work continue work-item-1137");

  const missing = deliveryArtWorkNextAction({
    ...common,
    context: { ...context, agent_source: { state: "credential-required" } },
  });
  assert.equal(missing.code, "agent-source-credential-required");
  assert.equal(missing.authority, "platform-engineering");
  assert.equal(missing.command, "npm run art -- work status work-item-1137");
});

test("owner evidence acquisition overrides the generic lifecycle evidence action", () => {
  for (const nextAction of [null, "review-evidence-required"]) {
    const action = deliveryArtWorkNextAction({
      artifactPaths: { evidence: "/private/worktree/.art/evidence.json" },
      context: {
        projection: {
          complete: false,
          gate: "evidence",
          next_action: nextAction,
          summary: "Review evidence is required.",
        },
        session: { owner_repo: "operator-orchestration-service" },
      },
      workItemId: "work-item-1172",
    });
    assert.deepEqual(action, {
      authority: "operator-orchestration-service",
      code: "owner-evidence-acquisition-required",
      command: "npm run art -- work continue work-item-1172",
      reason: "Run the owner repository evidence profile for the exact pushed source revision.",
    });
  }

  const decision = deliveryArtWorkDecisionNextAction({
    decisionPath: "/private/worktree/.art/decision.json",
    workItemId: "work-item-1172",
  });
  assert.doesNotMatch(decision.reason, /\/private\/worktree/);
  assert.match(decision.command, /--decision/);
});

test("architecture packet derives Security acceptance for an affected Landing Unit", () => {
  const architecture = {
    architecture: {
      required_human_gates: [
        {
          affected_landing_unit_ids: ["delivery-886-execution-proof"],
          authority_owner_repo: "operator-orchestration-service",
          authority_work_item_id: "work-item-1023",
        },
        {
          affected_landing_unit_ids: ["delivery-886-execution-proof"],
          authority_owner_repo: "security-architecture",
          authority_work_item_id: "work-item-1025",
        },
        {
          affected_landing_unit_ids: ["delivery-886-other-unit"],
          authority_owner_repo: "security-architecture",
          authority_work_item_id: "work-item-1026",
        },
      ],
    },
  };

  assert.deepEqual(
    architectureSecurityAcceptanceWorkItemIds({
      architecture,
      landingUnitId: "delivery-886-execution-proof",
    }),
    ["work-item-1025"],
  );
});

test("architecture v3 derives transition-specific human gates for one Landing Unit", () => {
  const architecture = {
    schema_version: 3,
    architecture: {
      required_human_gates: [
        {
          gate_id: "gate:normal-availability",
          affected_landing_unit_ids: ["delivery-886-execution-proof"],
          authority_owner_repo: "security-architecture",
          authority_work_item_id: "work-item-1026",
          blocked_transition: "before_operating_ready",
          evidence_requirement: "Approve the exact conformance evidence.",
        },
        {
          gate_id: "gate:implementation-admission",
          affected_landing_unit_ids: ["delivery-886-execution-proof"],
          authority_owner_repo: "security-architecture",
          authority_work_item_id: "work-item-1025",
          blocked_transition: "before_implementation",
          evidence_requirement: "Approve the implementation boundary.",
        },
      ],
    },
  };

  const gates = architectureHumanGatesForLandingUnit({
    architecture,
    landingUnitId: "delivery-886-execution-proof",
  });
  assert.deepEqual(
    gates.map((gate) => gate.gate_id),
    ["gate:implementation-admission", "gate:normal-availability"],
  );
  assert.deepEqual(
    architectureSecurityAcceptanceWorkItemIds({
      architecture,
      landingUnitId: "delivery-886-execution-proof",
    }),
    [],
  );
});

test("architecture v3 gates become pending only at their declared transition", () => {
  const implementationGate = {
    gate: {
      blocked_transition: "before_implementation",
    },
    status: "new",
  };
  const operatingGate = {
    gate: {
      blocked_transition: "before_operating_ready",
    },
    status: "new",
  };

  assert.equal(
    pendingArchitectureHumanGate({
      bindings: [operatingGate, implementationGate],
    }),
    implementationGate,
  );
  assert.equal(
    pendingArchitectureHumanGate({ bindings: [operatingGate] }),
    null,
  );
  assert.equal(
    pendingArchitectureHumanGate({
      bindings: [operatingGate],
      context: { source: { state: "merged" } },
      targetReadiness: "merge-ready",
    }),
    null,
  );
  assert.equal(
    pendingArchitectureHumanGate({
      bindings: [operatingGate],
      context: { source: { state: "merged" } },
      targetReadiness: "operating-ready",
    }),
    operatingGate,
  );
});

test("architecture v3 derives external start and close prerequisites", () => {
  const architecture = {
    schema_version: 3,
    architecture: {
      descendant_owner_map: [
        { work_item_id: "work-item-801", owner_repo: "workspace-governance" },
        { work_item_id: "work-item-802", owner_repo: "operator-orchestration-service" },
        { work_item_id: "work-item-803", owner_repo: "security-architecture" },
      ],
      landing_units: [
        {
          id: "delivery-698-implementation",
          covered_work_item_ids: ["work-item-802"],
        },
      ],
      work_item_execution_plan: [
        {
          work_item_id: "work-item-802",
          start_after_work_item_ids: ["work-item-801"],
          close_after_work_item_ids: ["work-item-803"],
        },
      ],
    },
  };

  const prerequisites = architectureExecutionPrerequisitesForLandingUnit({
    architecture,
    landingUnitId: "delivery-698-implementation",
  });
  assert.deepEqual(prerequisites, {
    close: [{ owner_repo: "security-architecture", work_item_id: "work-item-803" }],
    start: [{ owner_repo: "workspace-governance", work_item_id: "work-item-801" }],
  });
  assert.equal(
    pendingArchitectureExecutionPrerequisite({
      bindings: {
        close: [{ ...prerequisites.close[0], status: "new" }],
        start: [{ ...prerequisites.start[0], status: "done" }],
      },
    }),
    null,
  );
  assert.equal(
    pendingArchitectureExecutionPrerequisite({
      bindings: {
        close: [{ ...prerequisites.close[0], status: "new" }],
        start: [{ ...prerequisites.start[0], status: "done" }],
      },
      context: { projection: { gate: "art-closeout" } },
    }).work_item_id,
    "work-item-803",
  );
});

test("architecture packet identifies one exact Landing Unit for the session scope", () => {
  const architecture = {
    architecture: {
      landing_units: [
        {
          covered_work_item_ids: ["work-item-1026"],
          id: "delivery-886-console-execution-adapter",
        },
        {
          covered_work_item_ids: ["work-item-1027"],
          id: "delivery-886-execution-proof",
        },
      ],
    },
  };

  assert.equal(
    architectureLandingUnitId({
      architecture,
      coveredWorkItemIds: ["work-item-1027"],
    }),
    "delivery-886-execution-proof",
  );
});

test("work-session state rejects absolute paths and secret-shaped fields", async () => {
  assert.equal(
    deliveryArtWorkStateRoot({ HOME: "/home/operator" }),
    "/home/operator/.local/state/operator-orchestration-service/delivery-art/work",
  );
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-state-"));
  const store = createStore(root);
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  assert.throws(
    () => store.writeSession({ ...session, owner_repo: "/tmp/repo" }),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_state_invalid",
  );
  store.writeSession(session);
  const sessionDirectory = path.join(
    root,
    "sessions",
    encodeURIComponent(session.session_id),
  );
  assert.equal((await stat(sessionDirectory)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(path.join(sessionDirectory, "session.json"))).mode & 0o777,
    0o600,
  );
  assert.throws(
    () => store.writeSession({ ...session, api_token: "not-allowed" }),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_state_invalid",
  );
});

test("schema-v1 session state gains the resource manifest path on read", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-session-migrate-"));
  const store = createStore(root);
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  const persisted = structuredClone(session);
  delete persisted.artifacts.resource_manifest_file;
  const sessionDirectory = path.join(
    root,
    "sessions",
    encodeURIComponent(session.session_id),
  );
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(
    path.join(sessionDirectory, "session.json"),
    `${JSON.stringify(persisted, null, 2)}\n`,
    "utf8",
  );

  const restored = store.readBySessionId(session.session_id);

  assert.equal(
    restored.artifacts.resource_manifest_file,
    "resource-manifest.json",
  );
  assert.equal(validateDeliveryArtWorkSession(restored).valid, true);
});

test("architecture cutover inventory blocks an exact historical session binding", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cutover-inventory-"));
  const store = createStore(root);
  const decision = architectureBoundDecision(["work-item-963"]);
  const session = createDeliveryArtWorkSession({
    architectureFile: "artifacts/architecture.json",
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision,
  });
  const historical = architecturePacket("c", ["work-item-963"], {
    schemaVersion: 3,
  });
  store.writeSession(session);
  store.writeArtifact(session, session.architecture.artifact_file, historical);
  const guard = createDeliveryArtArchitectureCutoverGuard({ store });

  const inventory = await guard({
    deliveryId: session.delivery_id,
    historicalReference: {
      digest: historical.integrity.content_digest,
      uri: historical.custody.uri,
    },
  });

  assert.equal(inventory.allowed, false);
  assert.deepEqual(inventory.bound_sessions, [{
    covered_work_item_ids: ["work-item-963"],
    session_id: session.session_id,
    state: "implementation-ready",
  }]);
});

test("revised plan reports actual session continuity and detects changes during its read", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-plan-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = architecturePacket("a");
  const harness = createHarness(root, { architectureArtifact: original });
  const started = await harness.controller.start("963", { decision: architectureBoundDecision(["work-item-963"]) });
  assert.equal(started.state, "implementation-ready");
  const session = harness.store.readByAlias("work-item-963");
  const context = { callerId: session.caller_id, operatorId: session.operator.id };
  let source = { pristine: true, worktree_present: false, pull_request: { state: "missing" } };
  let canonicalStatus = "in-progress";
  let onInspect = () => {};
  const impact = createArchitectureSessionImpactReader({
    store: harness.store,
    readPlanningFacts: async () => [{ id: 963, status: canonicalStatus }],
    inspectSource: async () => {
      onInspect();
      return source;
    },
  });
  const compatible = await impact(architecturePacket("c"), context);
  assert.deepEqual(compatible.sessions, [{
    disposition: "refresh", reason: "scope-unchanged", owner_repo: session.owner_repo,
    work_item_ids: ["work-item-963"], open_work_item_id: "work-item-963",
  }]);
  const changed = architecturePacket("b");
  assert.equal((await impact(changed, context)).sessions[0].disposition, "rebuild");
  source = { pristine: false, pull_request: { state: "open", url: "https://private.example/pr/42" } };
  const used = await impact(changed, context);
  assert.equal(used.sessions[0].reason, "source-or-evidence-exists");
  assert.doesNotMatch(JSON.stringify(used), /private\.example/);
  assert.equal((await impact(architecturePacket("c", ["work-item-963", "work-item-964"]), context)).sessions[0].reason, "scope-regrouped");
  assert.equal((await impact(changed, { ...context, operatorId: "another-operator" })).sessions[0].open_work_item_id, null);

  onInspect = () => harness.store.writeArtifact(session, DELIVERY_SOURCE_REALIZATION_RECORD, { attempts: [{ state: "applying" }] });
  await assert.rejects(() => impact(changed, context), { code: "delivery_art_plan_impact_changed" });
  assert.equal((await impact(changed, context)).sessions[0].reason, "operation-pending");
  canonicalStatus = "done";
  assert.deepEqual((await impact(changed, context)).sessions, []);

  const direct = createHarness(path.join(root, "direct"));
  await direct.controller.start("963", { decision: acceptedDecision() });
  const directImpact = createArchitectureSessionImpactReader({
    store: direct.store,
    readPlanningFacts: async () => [{ id: 963, status: "in-progress" }],
    inspectSource: () => assert.fail("A work session with no plan requirement must retain its decision."),
  });
  assert.equal((await directImpact(changed, context)).sessions[0].disposition, "continues");
});

test("work start, restart, relocation, and continue preserve one reconstructable session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-controller-"));
  const first = createHarness(root);
  const decisionRequired = await first.controller.start("963");
  assert.equal(decisionRequired.state, "decision-required");
  assert.equal(decisionRequired.next_action.code, "landing-unit-decision-required");

  const decisionPath = first.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  const started = await first.controller.start("963", { decisionPath });
  assert.equal(started.state, "implementation-ready");
  assert.equal(first.continuationReads(), 2);
  assert.equal(started.next_action.code, "source-worktree-required");

  const persisted = first.store.readByAlias("work-item-963");
  const persistedText = await readFile(
    path.join(root, "sessions", encodeURIComponent(persisted.session_id), "session.json"),
    "utf8",
  );
  assert.equal(persistedText.includes("/tmp/reconstructed-oos-worktree"), false);

  const restarted = createHarness(root);
  restarted.relocate("/tmp/relocated-oos-worktree");
  const resumed = await restarted.controller.status("963");
  assert.equal(resumed.state, "source-work");
  assert.equal(resumed.next_action.code, "source-work-required");
  assert.match(resumed.next_action.command, /relocated-oos-worktree/);
  assert.equal(Object.hasOwn(resumed.projection, "next_action"), false);

  restarted.relocate(null);
  const continued = await restarted.controller.continue("963");
  assert.equal(continued.state, "source-work");
  assert.equal(restarted.store.readByAlias("delivery-958-work-item-963").session_id, persisted.session_id);
});

test("work-session compatibility plans preserve the exact Landing Unit identity", () => {
  const decision = acceptedDecision();
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision,
  });
  const plan = buildDeliveryArtLifecycleCompatibilityPlan({
    artifactPath: (relativePath) => `/tmp/work-session/${relativePath}`,
    repoRoot: "/tmp/worktree/operator-orchestration-service",
    session,
  });

  assert.equal(plan.landing_unit.id, session.landing_unit_id);
  assert.equal(
    plan.lifecycle_id,
    `lifecycle:${session.delivery_id}-${session.landing_unit_id}`,
  );
  assert.deepEqual(validateDeliveryArtLifecyclePlan(plan), {
    errors: [],
    valid: true,
  });
});

test("work continue rechecks repository admission before reconstructing source resources", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-admission-recheck-"));
  const harness = createHarness(root);
  const started = await harness.controller.start("963", {
    decision: acceptedDecision(),
  });
  assert.equal(started.state, "implementation-ready");
  assert.equal(harness.ownedWorktreeCreates(), 0);

  harness.setRepositoryAdmission({
    reason: "The active owner projection no longer admits this repository.",
    reason_code: "agent_source_repository_projection_stale",
    state: "blocked",
  });
  const blocked = await harness.controller.continue("963");
  assert.equal(blocked.state, "blocked");
  assert.equal(
    blocked.next_action.code,
    "agent_source_repository_projection_stale",
  );
  assert.equal(harness.ownedWorktreeCreates(), 0);
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);

  harness.setRepositoryAdmission({ state: "ready" });
  const recovered = await harness.controller.continue("963");
  assert.equal(recovered.state, "source-work");
  assert.equal(harness.ownedWorktreeCreates(), 1);
});

test("work start rejects a historical architecture packet with an explicit upgrade action", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-historical-start-"));
  const historical = architecturePacket("a", ["work-item-963"], {
    schemaVersion: 3,
  });
  const harness = createHarness(root, { architectureArtifact: historical });

  const result = await harness.controller.start("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  assert.equal(result.state, "blocked");
  assert.equal(
    result.configured_path.blockers.some(
      (blocker) => blocker.code === "delivery_art_architecture_upgrade_required",
    ),
    true,
  );
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("an existing session pinned to an unchanged historical architecture packet can continue", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-historical-continue-"));
  const current = architecturePacket("a");
  const harness = createHarness(root, { architectureArtifact: current });
  const started = await harness.controller.start("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });
  assert.equal(started.state, "implementation-ready");

  // Model a session retained from before the v5 cutover without reopening v3
  // admission for new work.
  const historical = architecturePacket("a", ["work-item-963"], {
    schemaVersion: 3,
  });
  const session = harness.store.readByAlias("work-item-963");
  harness.store.writeArtifact(
    session,
    session.architecture.artifact_file,
    historical,
  );
  harness.setCurrentArchitecture(historical);

  const continued = await harness.controller.continue("963");
  assert.equal(continued.state, "source-work");
  assert.equal(continued.architecture_supersession, undefined);
});

test("work continue cannot cross an open v6 implementation gate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-v5-gate-"));
  const architecture = {
    schema_version: 6,
    artifact_type: "delivery_art_architecture_packet",
    delivery_id: "delivery-958",
    covered_work_item_ids: ["work-item-963"],
    decision: { status: "architecture-ready" },
    custody: {
      state: "durable",
      uri: `wgcf://artifacts/delivery-art/sha256/${"c".repeat(64)}`,
    },
    integrity: { content_digest: `sha256:${"c".repeat(64)}` },
    architecture: {
      descendant_owner_map: [
        { work_item_id: "work-item-961", owner_repo: "workspace-governance" },
        { work_item_id: "work-item-963", owner_repo: "operator-orchestration-service" },
      ],
      landing_units: [
        {
          id: "delivery-958-work-item-963",
          covered_work_item_ids: ["work-item-963"],
        },
      ],
      work_item_execution_plan: [
        {
          work_item_id: "work-item-963",
          start_after_work_item_ids: ["work-item-961"],
          close_after_work_item_ids: [],
        },
      ],
      required_human_gates: [
        {
          gate_id: "gate:implementation-admission",
          authority_owner_repo: "security-architecture",
          authority_work_item_id: "work-item-962",
          affected_landing_unit_ids: ["delivery-958-work-item-963"],
          blocked_transition: "before_implementation",
          evidence_requirement: "Approve the implementation boundary.",
        },
      ],
    },
  };
  const harness = createHarness(root, {
    architectureArtifact: architecture,
    gateStatuses: {
      "work-item-961": "done",
      "work-item-962": "in-progress",
    },
  });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];

  const started = await harness.controller.start("963", { decision });
  assert.equal(started.state, "blocked");
  assert.equal(started.next_action.code, "architecture-human-gate-required");
  assert.equal(harness.store.readByAlias("work-item-963"), null);

  const stillBlocked = await harness.controller.start("963", { decision });
  assert.equal(stillBlocked.next_action.code, "architecture-human-gate-required");

  harness.setGateStatus("work-item-962", "done");
  harness.setGateStatus("work-item-961", "in-progress");
  const prerequisiteBlocked = await harness.controller.start("963", { decision });
  assert.equal(
    prerequisiteBlocked.next_action.code,
    "architecture-prerequisite-required",
  );

  harness.setGateStatus("work-item-961", "done");
  const resumed = await harness.controller.start("963", { decision });
  assert.equal(resumed.next_action.code, "source-worktree-required");
});

test("superseded pristine sessions fail closed and reconstruct with a receipt", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-superseded-"));
  const original = architecturePacket("a");
  const replacement = architecturePacket("b");
  const harness = createHarness(root, { architectureArtifact: original });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  harness.setCurrentArchitecture(replacement);

  const blocked = await harness.controller.continue("963");
  assert.equal(blocked.state, "architecture-superseded");
  assert.equal(
    blocked.next_action.code,
    "architecture-reconstruction-required",
  );
  assert.equal(blocked.architecture_supersession.reconstructable, true);
  await assert.rejects(
    harness.controller.merge("963"),
    (error) =>
      error.code === "delivery_art_work_session_merge_not_ready" &&
      error.details?.current_state === "architecture-superseded",
  );
  await assert.rejects(
    harness.controller.close("963"),
    (error) =>
      error.code === "delivery_art_work_session_closeout_not_ready" &&
      error.details?.current_state === "architecture-superseded",
  );

  const reconstructed = await harness.controller.reconstruct("963");
  assert.equal(reconstructed.state, "implementation-ready");
  assert.equal(
    reconstructed.architecture_supersession_receipt.superseded_session
      .architecture.digest,
    original.integrity.content_digest,
  );
  assert.equal(
    reconstructed.architecture_supersession_receipt.replacement_session
      .architecture.digest,
    replacement.integrity.content_digest,
  );
  assert.equal(
    reconstructed.architecture_supersession_receipt.pristine_proof.source
      .base_commit_available,
    true,
  );
  assert.equal(
    harness.store.readArtifact(
      harness.store.readByAlias("work-item-963"),
      "artifacts/architecture.json",
    ).integrity.content_digest,
    replacement.integrity.content_digest,
  );
  await stat(harness.store.architectureSupersessionReceiptPath(
    reconstructed.architecture_supersession_receipt.receipt_id,
  ));
  const rebuilt = await harness.controller.status("963");
  const access = await harness.controller.prepareSourceCredential("963", {
    callerId: decision.caller_id, operatorId: decision.operator.id,
  });
  assert.equal(access.session_id, rebuilt.session_id);
  assert.equal(access.source_start_digest, rebuilt.source_access_scope.source_start_digest);
  assert.equal(access.subject.work_item_ref, rebuilt.source_access_scope.work_item_ref);
  assert.equal(access.proof.decision.architecture.artifact_location.recorded_artifact_digest,
    replacement.integrity.content_digest);
});

for (const phase of ["prepared", "activated"]) {
  test(`rebuild resumes the original command from ${phase} and retains an older owner draft`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "oos-work-rebuild-"));
    try {
      const original = architecturePacket("a");
      const updated = architecturePacket("b");
      const first = createHarness(root, { architectureArtifact: original });
      const decision = acceptedDecision();
      decision.architecture = { required: true, artifact_location: {
        repo: "operator-orchestration-service", relative_path: ".art/architecture.json",
      } };
      decision.human_gate_work_item_ids.security_acceptance = [];
      await first.controller.start("963", { decision });
      const previous = first.store.readByAlias("work-item-963");
      const objective = "Preserve the user-authored export changes.";
      const changeSet = {
        schema_version: 1, change_set_id: "operator-change-set:sample", session_id: previous.session_id,
        base_commit: previous.landing_unit.base_commit, objective_digest: canonicalDigest(objective),
        commit_message: "Add the export view", operations: [{ action: "create", path: "export.js", expected_digest: null, content: "// Exact private text\r\n" }],
      };
      const record = { session_id: previous.session_id, revision: previous.updated_at, attempts: [
        { state: "draft-ready", objective, change_set: changeSet, change_set_digest: canonicalDigest(changeSet) },
      ] };
      // Upgrade an existing save from the old on-disk layout.
      await writeFile(first.store.artifactPath(previous, DELIVERY_SOURCE_REALIZATION_RECORD), JSON.stringify(record));
      const intent = "source-intent:rebuild-test";
      if (phase === "activated") first.store.writeArtifact(previous, "artifacts/source-intent.json", {
        schema_version: 1, artifact_type: "delivery-art-source-intent-binding", session_id: previous.session_id,
        source_intent_ref: intent,
      });
      first.setCurrentArchitecture(updated);
      const activate = first.store.activateReplacement;
      first.store.activateReplacement = (...args) => {
        if (phase === "activated") activate(...args);
        throw new Error("Interrupted during generation switch");
      };
      const identity = { workItemId: "963", callerId: previous.caller_id, operatorId: previous.operator.id };
      const command = { command_id: "work-session-command:rebuild-proof", expected_session_revision: previous.updated_at };
      const revocations = [];
      const unused = () => { throw new Error("Draft inspection must not touch source or a model"); };
      const sourceCredentials = phase === "activated" ? {
        ensureSourceCredential: unused, withSourceLease: unused,
        async stopSourceCredential(scope) {
          revocations.push(scope);
          return { state: revocations.length === 1 ? "pending" : "succeeded", operation_id: "platform-operation:rebuild-test" };
        },
      } : null;
      const beforeRestart = createDeliveryArtWorkSessionService({ controller: first.controller, store: first.store, sourceCredentials });
      await assert.rejects(beforeRestart.execute({ ...identity, action: "reconstruct", command }), /Interrupted/);
      assert.equal(beforeRestart.readCommand({ ...identity, commandId: command.command_id }).rebuild_revision, previous.updated_at);
      const transition = first.store.readReplacement(previous.session_id);
      assert.equal(transition.state, phase);
      await assert.rejects(readFile(first.store.artifactPath(transition.replacement, "session.json")), { code: "ENOENT" });
      assert.deepEqual(JSON.parse(await readFile(first.store.artifactPath(previous, DELIVERY_SOURCE_REALIZATION_RECORD), "utf8")), record);
      assert.equal(first.store.readByAlias("work-item-963").session_id,
        phase === "activated" ? transition.replacement.session_id : previous.session_id);

      const restarted = createHarness(root, { architectureArtifact: updated });
      const service = createDeliveryArtWorkSessionService({ controller: restarted.controller, store: restarted.store, sourceCredentials });
      assert.deepEqual((await service.read(identity)).pending_rebuild, command);
      if (sourceCredentials) {
        await assert.rejects(service.execute({ ...identity, action: "reconstruct", command }), { code: "delivery_art_work_session_rebuild_revocation_pending" });
        assert.deepEqual((await service.read(identity)).pending_rebuild, command);
      }
      const result = await service.execute({ ...identity, action: "reconstruct", command });
      assert.equal(result.session_id, transition.replacement.session_id);
      assert.equal(JSON.parse(await readFile(restarted.store.artifactPath(transition.replacement, "session.json"), "utf8")).session_id, result.session_id);
      assert.equal(result.source_authorization, undefined);
      if (sourceCredentials) {
        assert.equal(result.source_access_scope.predecessor_intent_ref, intent);
        assert.deepEqual((await service.read(identity)).source_access_scope, result.source_access_scope);
        assert.equal(revocations.length, 2);
        assert.deepEqual(revocations[0], revocations[1]);
        assert.equal(revocations[0].sessionId, previous.session_id);
        assert.equal(revocations[0].intentId, intent);
      }
      assert.equal((await service.execute({ ...identity, action: "reconstruct", command })).replayed, true);
      assert.equal(restarted.store.readBySessionId(previous.session_id), null);
      assert.equal(restarted.store.listSessions().length, 1);
      assert.equal((await service.read(identity)).pending_rebuild, undefined);
      const drafts = createDeliveryArtSourceRealizationService({
        store: restarted.store, workSessionController: restarted.controller,
        sourceAdapter: { applySourceRealization: unused, captureRealizationContext: unused },
        gatewayClient: { invoke: unused }, lifecycleContext: { project: unused },
      });
      await assert.rejects(drafts.draft(identity), { code: "delivery_art_source_realization_draft_missing" });
      await assert.rejects(drafts.draft({ ...identity, retained: true, operatorId: "different" }), { code: "delivery_art_source_realization_identity_mismatch" });
      const retained = await drafts.draft({ ...identity, retained: true });
      assert.deepEqual(retained.change_set, changeSet);
      assert.equal(retained.retained_for_session, result.session_id);
      assert.equal(retained.same_repository, true);
      assert.equal(retained.accepted, false);
      const config = loadConfig({ CALLER_ALLOWED_IDS: identity.callerId,
        CALLER_AUTH_SECRETS_JSON: JSON.stringify({ [identity.callerId]: "test-secret" }),
        OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON: JSON.stringify({ [identity.callerId]: identity.operatorId }),
      });
      const app = createApp({ config, deliveryArtWorkSessionService: createDeliveryArtWorkSessionService({
        controller: restarted.controller, store: restarted.store, sourceRealization: drafts,
      }) });
      const request = Readable.from([]);
      request.method = "GET";
      request.url = "/v1/delivery-work-items/963/work-session/realization/draft?retained=1";
      request.headers = { "x-oos-caller-id": identity.callerId, "x-oos-caller-secret": "test-secret", "x-oos-operator-id": identity.operatorId };
      let response;
      await app(request, { writeHead(status) { assert.equal(status, 200); }, end(value) { response = JSON.parse(value); } });
      assert.deepEqual(response, retained);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

test("invalid supersession receipts do not replace the persisted session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-superseded-invalid-receipt-"));
  const original = architecturePacket("a");
  const replacement = architecturePacket("b");
  const harness = createHarness(root, { architectureArtifact: original });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  const originalSession = harness.store.readByAlias("work-item-963");
  harness.setCurrentArchitecture(replacement);
  harness.setPristineSource({ unexpected_receipt_field: true });

  await assert.rejects(
    harness.controller.reconstruct("963"),
    { code: "delivery_art_work_session_supersession_receipt_invalid" },
  );

  const retainedSession = harness.store.readByAlias("work-item-963");
  assert.equal(retainedSession.updated_at, originalSession.updated_at);
  assert.equal(
    harness.store.readArtifact(
      retainedSession,
      retainedSession.architecture.artifact_file,
    ).integrity.content_digest,
    original.integrity.content_digest,
  );
  await assert.rejects(
    stat(harness.store.architectureSupersessionReceiptPath(
      `architecture-supersession:${originalSession.session_id}:${replacement.integrity.content_digest}`,
    )),
    { code: "ENOENT" },
  );
});

test("architecture reconstruction resolves the base from the replacement owner repo", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-superseded-owner-"));
  const original = architecturePacket("a");
  const replacement = architecturePacket("b");
  replacement.architecture.descendant_owner_map[0].owner_repo =
    "workspace-governance";
  const currentContinuation = continuation();
  const harness = createHarness(root, {
    architectureArtifact: original,
    continuationByWorkItemId: {
      "work-item-963": currentContinuation,
    },
  });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });

  currentContinuation.continuation_context.target_item.owner_repo =
    "workspace-governance";
  harness.setCurrentArchitecture(replacement);

  const reconstructed = await harness.controller.reconstruct("963");
  const replacementSession = harness.store.readByAlias("work-item-963");

  assert.equal(reconstructed.state, "implementation-ready");
  assert.deepEqual(harness.resolveBaseCalls(), [
    {
      baseRef: "origin/main",
      ownerRepo: "workspace-governance",
    },
  ]);
  assert.equal(replacementSession.owner_repo, "workspace-governance");
  assert.equal(replacementSession.landing_unit.base_commit, "b".repeat(40));
});

test("current architecture reconstructs a pristine invalid owner base", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-invalid-owner-base-"));
  const architecture = architecturePacket("b");
  architecture.architecture.descendant_owner_map[0].owner_repo =
    "workspace-governance";
  const currentContinuation = continuation();
  currentContinuation.continuation_context.target_item.owner_repo =
    "workspace-governance";
  const harness = createHarness(root, {
    architectureArtifact: architecture,
    continuationByWorkItemId: {
      "work-item-963": currentContinuation,
    },
  });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  const predecessor = harness.store.readByAlias("work-item-963");
  const savedDraft = { attempts: [{ state: "draft-ready", change_set: { content: "Exact private text\r\n" } }] };
  harness.store.writeArtifact(predecessor, DELIVERY_SOURCE_REALIZATION_RECORD, savedDraft);
  harness.setPristineSource({
    base_commit_available: false,
    changed_files: [],
    local_branch_head: null,
    pristine: true,
    reasons: [],
    remote_branch_head: null,
    worktree_head: null,
    worktree_present: false,
  });

  const blocked = await harness.controller.status("963");
  assert.equal(blocked.state, "blocked");
  assert.equal(
    blocked.next_action.code,
    "source-binding-reconstruction-required",
  );

  const reconstructed = await harness.controller.reconstruct("963");
  const replacementSession = harness.store.readByAlias("work-item-963");

  assert.equal(reconstructed.state, "implementation-ready");
  assert.deepEqual(harness.store.readPredecessor(replacementSession), predecessor);
  assert.deepEqual(harness.store.readArtifact(predecessor, DELIVERY_SOURCE_REALIZATION_RECORD), savedDraft);
  assert.equal(harness.store.readArtifact(replacementSession, DELIVERY_SOURCE_REALIZATION_RECORD), null);
  assert.equal(reconstructed.source_binding_repair.owner_repo, "workspace-governance");
  assert.equal(
    reconstructed.source_binding_repair.previous_base_commit,
    "a".repeat(40),
  );
  assert.equal(
    reconstructed.source_binding_repair.replacement_base_commit,
    "b".repeat(40),
  );
  assert.equal(replacementSession.owner_repo, "workspace-governance");
  assert.equal(replacementSession.landing_unit.base_commit, "b".repeat(40));
  assert.deepEqual(harness.resolveBaseCalls(), [
    { baseRef: "origin/main", ownerRepo: "workspace-governance" },
  ]);
});

test("work start rejects a superseded architecture before creating a session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-stale-start-"));
  const harness = createHarness(root, {
    architectureArtifact: architecturePacket("a"),
  });
  harness.setCurrentArchitecture(architecturePacket("b"));
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];

  const blocked = await harness.controller.start("963", { decision });
  assert.equal(blocked.state, "blocked");
  assert.equal(
    blocked.configured_path.blockers[0].code,
    "delivery_art_work_session_architecture_superseded",
  );
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("source-only architecture refresh neither invalidates nor duplicates a work session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-stable-architecture-"));
  const original = architecturePacket("a");
  const sourceOnlyRefresh = structuredClone(original);
  sourceOnlyRefresh.integrity.content_digest = `sha256:${"b".repeat(64)}`;
  sourceOnlyRefresh.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${"b".repeat(64)}`;
  const harness = createHarness(root, { architectureArtifact: original });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];

  harness.setCurrentArchitecture(sourceOnlyRefresh);
  const started = await harness.controller.start("963", { decision });
  assert.equal(started.state, "implementation-ready");
  const session = harness.store.readByAlias("work-item-963");
  assert.equal(
    harness.store.readArtifact(
      session,
      session.architecture.artifact_file,
    ).integrity.content_digest,
    sourceOnlyRefresh.integrity.content_digest,
  );

  const status = await harness.controller.status("963");
  assert.notEqual(status.state, "architecture-superseded");
  assert.equal(status.architecture_supersession, undefined);
});

test("unrelated architecture changes do not invalidate an unchanged active Landing Unit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-local-architecture-"));
  const original = architecturePacket("a");
  original.architecture.required_human_gates = [{
    affected_landing_unit_ids: ["delivery-958-work-item-963"],
    authority_owner_repo: "security-architecture",
    authority_work_item_id: "work-item-962",
    blocked_transition: "before_source_merge",
    evidence_prerequisite_work_item_ids: ["work-item-960"],
    evidence_requirement: "Review the exact active source head.",
    gate_id: "gate:active-source",
  }];
  const harness = createHarness(root, { architectureArtifact: original });
  await harness.controller.start("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  const unrelatedChange = structuredClone(original);
  unrelatedChange.integrity.content_digest = `sha256:${"e".repeat(64)}`;
  unrelatedChange.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${"e".repeat(64)}`;
  unrelatedChange.decision.rationale = "Correct an unrelated Landing Unit.";
  unrelatedChange.architecture.landing_units.push({
    covered_work_item_ids: ["work-item-964"],
    id: "delivery-958-work-item-964",
    owner_repo: "security-architecture",
    source_backed: true,
  });
  unrelatedChange.architecture.required_human_gates[0]
    .evidence_prerequisite_work_item_ids.push("work-item-961");
  harness.setCurrentArchitecture(unrelatedChange);

  const compatible = await harness.controller.status("963");
  assert.equal(compatible.state, "architecture-refresh-required");
  assert.equal(
    compatible.next_action.code,
    "architecture-compatible-refresh-required",
  );
  assert.equal(compatible.architecture_supersession, undefined);
  const refreshedAccess = await harness.controller.prepareSourceCredential("963", {
    callerId: "governance-operations-console", operatorId: "operator:workspace-owner",
  });
  assert.equal(refreshedAccess.source_start_digest, compatible.source_access_scope.source_start_digest);
  assert.equal(refreshedAccess.proof.decision.architecture.artifact_location.recorded_artifact_digest,
    unrelatedChange.integrity.content_digest);

  const interruptedSession = harness.store.readByAlias("work-item-963");
  harness.store.writeArtifact(
    interruptedSession,
    interruptedSession.architecture.artifact_file,
    unrelatedChange,
  );
  harness.store.writeArtifact(
    interruptedSession,
    interruptedSession.artifacts.review_packet_file,
    {
      work_start: {
        artifact_digest: `sha256:${"c".repeat(64)}`,
        artifact_ref: `wgcf://artifacts/delivery-art/sha256/${"c".repeat(64)}`,
      },
    },
  );
  harness.store.writeArtifact(
    interruptedSession,
    interruptedSession.artifacts.readiness_receipt_file,
    { receipt_id: "stale-readiness" },
  );
  const resumable = await harness.controller.status("963");
  assert.equal(resumable.state, "architecture-refresh-required");

  await harness.controller.continue("963");
  const refreshedSession = harness.store.readByAlias("work-item-963");
  const refreshedArchitecture = harness.store.readArtifact(
    refreshedSession,
    refreshedSession.architecture.artifact_file,
  );
  const refreshedWorkStart = harness.store.readArtifact(
    refreshedSession,
    refreshedSession.artifacts.work_start_file,
  );
  assert.equal(
    refreshedArchitecture.integrity.content_digest,
    unrelatedChange.integrity.content_digest,
  );
  assert.equal(
    refreshedWorkStart.architecture.packet_digest,
    unrelatedChange.integrity.content_digest,
  );
  assert.equal(
    harness.store.readArtifact(
      refreshedSession,
      refreshedSession.artifacts.review_packet_file,
    ),
    null,
  );
  assert.equal(
    harness.store.readArtifact(
      refreshedSession,
      refreshedSession.artifacts.readiness_receipt_file,
    ),
    null,
  );

  const activeGateChange = structuredClone(unrelatedChange);
  activeGateChange.integrity.content_digest = `sha256:${"f".repeat(64)}`;
  activeGateChange.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${"f".repeat(64)}`;
  activeGateChange.architecture.required_human_gates[0]
    .authority_work_item_id = "work-item-961";
  harness.setCurrentArchitecture(activeGateChange);

  const superseded = await harness.controller.status("963");
  assert.equal(superseded.state, "architecture-superseded");
  assert.equal(
    superseded.next_action.code,
    "architecture-reconstruction-required",
  );
});

test("a gated handoff remains compatible when only the authority attempt identity changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-gated-handoff-refresh-"));
  const original = architecturePacket("a");
  original.architecture.required_human_gates = [{
    affected_landing_unit_ids: ["delivery-958-work-item-963"],
    authority_owner_repo: "security-architecture",
    authority_work_item_id: "work-item-962",
    blocked_transition: "before_source_merge",
    evidence_prerequisite_work_item_ids: ["work-item-960"],
    evidence_requirement: "Review the exact active source head.",
    gate_id: "gate:active-source",
  }];
  original.architecture.evidence_receipt_handoffs = [{
    acceptance: "Security accepts the exact candidate before merge.",
    artifact: "exact candidate decision",
    consumer: "operator-orchestration-service",
    consumer_landing_unit_id: "delivery-958-work-item-963",
    consumer_work_item_id: "work-item-963",
    handoff_id: "handoff:962-963",
    integration_point: "accepted source boundary",
    producer: "security-architecture",
    producer_landing_unit_id: "delivery-958-security-repair",
    producer_work_item_id: "work-item-962",
  }];
  const harness = createHarness(root, { architectureArtifact: original });
  await harness.controller.start("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });

  const refreshed = structuredClone(original);
  refreshed.integrity.content_digest = `sha256:${"e".repeat(64)}`;
  refreshed.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${"e".repeat(64)}`;
  refreshed.architecture.evidence_receipt_handoffs[0]
    .producer_landing_unit_id = "delivery-958-security-refresh";
  harness.setCurrentArchitecture(refreshed);

  const compatible = await harness.controller.status("963");
  assert.equal(compatible.state, "architecture-refresh-required");
  assert.equal(
    compatible.next_action.code,
    "architecture-compatible-refresh-required",
  );
  assert.equal(compatible.architecture_supersession, undefined);

  refreshed.architecture.evidence_receipt_handoffs[0].acceptance =
    "Security accepts a different boundary.";
  refreshed.integrity.content_digest = `sha256:${"f".repeat(64)}`;
  refreshed.custody.uri =
    `wgcf://artifacts/delivery-art/sha256/${"f".repeat(64)}`;
  harness.setCurrentArchitecture(refreshed);

  const changedContract = await harness.controller.status("963");
  assert.equal(changedContract.state, "architecture-superseded");
  assert.equal(
    changedContract.next_action.code,
    "architecture-reconstruction-required",
  );
});

test("superseded sessions with source or evidence activity cannot reconstruct", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-superseded-active-"));
  const harness = createHarness(root, {
    architectureArtifact: architecturePacket("a"),
  });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPristineSource({
    changed_files: ["src/changed.js"],
    pristine: false,
    reasons: ["worktree-has-changes"],
  });

  const sourceBlocked = await harness.controller.status("963");
  assert.equal(sourceBlocked.next_action.code, "architecture-recovery-required");
  await assert.rejects(
    harness.controller.reconstruct("963"),
    (error) =>
      error.code === "delivery_art_work_session_reconstruction_not_pristine",
  );

  harness.setPristineSource({ changed_files: [], pristine: true, reasons: [] });
  const session = harness.store.readByAlias("work-item-963");
  harness.store.writeArtifact(session, session.artifacts.evidence_file, {
    evidence: { changed_surfaces: ["src/changed.js"] },
  });
  const evidenceBlocked = await harness.controller.status("963");
  assert.equal(evidenceBlocked.architecture_supersession.reconstructable, false);
});

test("reviewed open source survives a changed verification plan only at the original approved head", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-reviewed-source-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = architecturePacket("a");
  const harness = createHarness(root, { architectureArtifact: original });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: { repo: "operator-orchestration-service", relative_path: ".art/architecture.json" },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  const session = harness.store.readByAlias("work-item-963");
  const corrected = structuredClone(original);
  corrected.integrity.content_digest = `sha256:${"c".repeat(64)}`;
  corrected.custody.uri = `wgcf://artifacts/delivery-art/sha256/${"c".repeat(64)}`;
  corrected.conformance_plan = { required: true, cases: [] };
  harness.setCurrentArchitecture(corrected);
  const pullRequest = {
    state: "open", url: "https://github.com/example/owner/pull/19", base_ref: "main",
    head_commit: "a".repeat(40), merge_commit: null,
    review: { approved: true, reviewed_head_commit: "a".repeat(40) },
  };
  harness.setPullRequest(pullRequest);
  harness.setPristineSource({
    pristine: false, worktree_present: true, remote_branch_head: pullRequest.head_commit,
    reasons: ["reviewed-pull-request-exists"], pull_request: pullRequest,
  });
  const state = await harness.controller.status("963");
  assert.equal(state.next_action.code, "architecture-reviewed-source-refresh-required");
  const recovery = {
    mode: "resume-reviewed-source", session_id: session.session_id, session_revision: session.updated_at,
    pull_request: { url: pullRequest.url, head_commit: pullRequest.head_commit, merge_commit: null },
    reason: "Keep the same approved source and run the revised verification plan.",
  };
  await assert.rejects(harness.controller.recover("963", {
    operatorId: session.operator.id,
    recovery: { ...recovery, pull_request: { ...recovery.pull_request, head_commit: "f".repeat(40) } },
  }), { code: "delivery_art_work_session_recovery_source_mismatch" });

  await harness.controller.recover("963", { operatorId: session.operator.id, recovery });
  const refreshed = harness.store.readByAlias("work-item-963");
  assert.equal(refreshed.session_id, session.session_id);
  assert.equal(refreshed.landing_unit.branch, session.landing_unit.branch);
  assert.deepEqual(harness.store.readArtifact(refreshed, refreshed.architecture.artifact_file), corrected);
  const archive = harness.store.readArtifact(refreshed, `artifacts/reviewed-source-refresh-${"a".repeat(64)}.json`);
  assert.deepEqual(archive.pull_request, recovery.pull_request);
  assert.deepEqual(archive.records[0].value, original);
});

test("Work Session reports only failed checks for its current owner revision", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-failed-check-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const harness = createHarness(root);
  await harness.controller.start("963", { decision: acceptedDecision() });
  harness.relocate("/tmp/retained-review-checkout");
  harness.setFacts({ source: "pushed", evidence: "invalid" });
  harness.setProjection({ complete: false, gate: null, next_action: "project-review-evidence",
    state: "review-evidence-retry-required", summary: "Verification did not pass." });

  const expected = { name: "TypeScript validation", reason: "TypeScript validation failed for the exact owner source revision." };
  const check = { name: expected.name, summary: expected.reason, result: "fail",
    source_revisions: [{ repo: "operator-orchestration-service", commit: "a".repeat(40) }], command: "npm run typecheck" };
  const evidence = { validations: [check, { ...check, result: "pass" },
    { ...check, source_revisions: [{ repo: "operator-orchestration-service", commit: "b".repeat(40) }] },
    { ...check, source_revisions: [{ repo: "another-owner", commit: "a".repeat(40) }] }] };
  harness.setLifecycleEvidence({ acquisition: { state: "blocked", source_revision: "a".repeat(40) }, evidence });
  assert.deepEqual((await harness.controller.status("963")).failed_verification_checks, [expected]);
  harness.setLifecycleEvidence({ acquisition: { state: "blocked", source_revision: "b".repeat(40) }, evidence });
  assert.equal((await harness.controller.status("963")).failed_verification_checks, undefined);
});

test("recovery archives a merged session without certifying missing pre-merge evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recovery-"));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPristineSource({
    changed_files: ["src/changed.js"],
    pristine: false,
    reasons: ["merged-source-activity"],
  });
  const recovery = {
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the incomplete merged session before a new reviewed Landing Unit.",
    pull_request: {
      url: "https://example.test/pr/1",
      head_commit: "a".repeat(40),
      merge_commit: "b".repeat(40),
    },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });
  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.next_action.code, "art-blocker-review-required");
  assert.equal(result.recovery_receipt.missing_premerge_review_packet, true);
  assert.equal(result.recovery_receipt.missing_readiness_receipt, true);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(
      harness.store.recoveredSessionDirectory(original.session_id),
      "session.json",
    ), "utf8")),
    original,
  );
  await stat(path.join(
    harness.store.recoveredSessionDirectory(original.session_id),
    "artifacts/architecture.json",
  ));
  assert.deepEqual(
    harness.store.readRecoveryReceiptBySessionId(original.session_id),
    result.recovery_receipt,
  );

  const rebound = structuredClone(original);
  rebound.session_id = `${original.session_id}:r1`;
  rebound.landing_unit.branch = "feature/963-unrelated-rebound";
  harness.store.writeSession(rebound);
  const reboundStatus = await harness.controller.status("963");
  assert.equal(reboundStatus.state, "blocked");
  assert.equal(
    reboundStatus.next_action.code,
    "delivery_art_work_session_recovery_supersession_required",
  );
  harness.store.removeSession(rebound);

  harness.setSourceArchitecture(architecturePacket("b"));
  decision.landing_unit.branch = "feature/963-second-change-same-identity";
  const missingSupersession = await harness.controller.start("963", { decision });
  assert.equal(missingSupersession.state, "blocked");
  assert.equal(
    missingSupersession.configured_path.blockers.some((entry) =>
      entry.code ===
        "delivery_art_work_session_recovery_supersession_required"),
    true,
  );
  decision.landing_unit.supersedes_recoveries = [{
    landing_unit_id: original.landing_unit_id,
    recovery_receipt_id: result.recovery_receipt.receipt_id,
    session_id: original.session_id,
  }];
  const successor = await harness.controller.start("963", { decision });
  assert.equal(
    successor.session_id,
    "work-session:delivery-958:delivery-958-work-item-963:r1",
  );
  assert.deepEqual(
    harness.store.readByAlias("work-item-963").landing_unit
      .supersedes_recoveries,
    decision.landing_unit.supersedes_recoveries,
  );
  harness.store.removeSession(harness.store.readByAlias("work-item-963"));

  const replay = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });
  assert.deepEqual(replay.recovery_receipt, result.recovery_receipt);
  await writeFile(path.join(root, "index.json"), `${JSON.stringify({
    schema_version: 1,
    aliases: { "work-item-963": [original.session_id] },
  })}\n`);
  await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "index.json"), "utf8")).aliases, {});

  await rename(
    harness.store.recoveredSessionDirectory(original.session_id),
    path.join(root, "sessions", encodeURIComponent(original.session_id)),
  );
  const resumed = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });
  assert.deepEqual(resumed.recovery_receipt, result.recovery_receipt);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  await writeFile(path.join(
    harness.store.recoveredSessionDirectory(original.session_id),
    "session.json",
  ), `${JSON.stringify({ ...original, updated_at: "2026-01-01T00:00:00.000Z" })}\n`);
  assert.throws(
    () => harness.store.readRecoveryReceiptBySessionId(original.session_id),
    (error) => error.code === "delivery_art_work_session_recovery_receipt_invalid",
  );
});

test("recovery archives an incomplete local-draft packet without treating it as pre-merge proof", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-local-draft-recovery-"));
  const harness = createHarness(root);
  await harness.controller.start("963", { decision: acceptedDecision() });
  const original = harness.store.readByAlias("work-item-963");
  const localDraft = {
    status: "draft",
    custody: {
      backend: "local-filesystem",
      persisted_at: null,
      receipt_ref: null,
      state: "local-draft",
      supersedes: null,
      uri: "local://delivery-art/review-packet-local-draft.json",
    },
  };
  harness.store.writeArtifact(
    original,
    original.artifacts.review_packet_file,
    localDraft,
  );
  harness.relocate("/tmp/oos-work-local-draft-recovery");
  harness.setFacts({
    evidence: "ready",
    pull_request: "merged",
    review_packet: "local-draft",
    source: "pushed",
  });
  harness.setProjection({
    complete: false,
    gate: "blocked",
    next_action: null,
    state: "pre-merge-source-binding-invalid",
    summary: "The pull request merged before Review Packet readiness.",
  });
  const recovery = {
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the merged session and its incomplete local-draft packet before replacement work.",
    pull_request: {
      url: "https://example.test/pr/1",
      head_commit: "a".repeat(40),
      merge_commit: "b".repeat(40),
    },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });

  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.recovery_receipt.missing_premerge_review_packet, true);
  assert.equal(result.recovery_receipt.missing_readiness_receipt, true);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(
      harness.store.recoveredSessionDirectory(original.session_id),
      original.artifacts.review_packet_file,
    ), "utf8")),
    localDraft,
  );
});

test("recovery preserves an exact durable merge-ready packet after architecture supersession", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-evidence-recovery-"));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  const decision = architectureBoundDecision(["work-item-963"]);
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  const pullRequest = {
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  };
  const packet = durableMergeReadyPacket(original, pullRequest);
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, packet);
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPullRequest(pullRequest);
  harness.setPristineSource({ pristine: false, reasons: ["merged-source-activity"] });
  const recovery = {
    mode: "archive-merged-evidence",
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the merged superseded session while preserving its merge-ready packet.",
    pull_request: {
      url: pullRequest.url,
      head_commit: pullRequest.head_commit,
      merge_commit: pullRequest.merge_commit,
    },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });

  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.recovery_receipt.mode, "archive-merged-evidence");
  assert.equal(result.recovery_receipt.missing_premerge_review_packet, false);
  assert.equal(result.recovery_receipt.missing_readiness_receipt, true);
  assert.deepEqual(result.recovery_receipt.preserved_review_packet, {
    content_digest: packet.integrity.content_digest,
    custody_uri: packet.custody.uri,
    status: "merge-ready",
  });
  assert.deepEqual(
    JSON.parse(await readFile(path.join(
      harness.store.recoveredSessionDirectory(original.session_id),
      original.artifacts.review_packet_file,
    ), "utf8")),
    packet,
  );
  assert.deepEqual((await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  })).recovery_receipt, result.recovery_receipt);
});

test("the exact merged session records operating evidence with expired source access", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-merged-operating-continuation-"));
  t.after(() => rm(root, { recursive: true }));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  await harness.controller.start("963", { decision: architectureBoundDecision(["work-item-963"]) });
  const original = harness.store.readByAlias("work-item-963");
  const pullRequest = {
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  };
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, durableMergeReadyPacket(original, pullRequest));
  const priorBinding = {
    schema_version: 1,
    artifact_type: "delivery-art-source-intent-binding",
    session_id: original.session_id,
    source_intent_ref: "source-intent:expired",
  };
  harness.store.writeArtifact(original, "artifacts/source-intent.json", priorBinding);
  harness.relocate("/tmp/retained-review-checkout");
  harness.setPullRequest(pullRequest);
  harness.setFacts({ pull_request: "merged", review_packet: "merge-ready", operating_evidence: "required" });
  harness.setProjection({ complete: false, gate: null, next_action: "acquire-operating-evidence",
    state: "operating-evidence-acquisition-required", summary: "Verify operating evidence." });
  let acquisitions = 0;
  let sourceRequests = 0;
  const expired = async () => {
    sourceRequests += 1;
    throw Object.assign(new Error("Source approval expired."), { code: "platform_source_intent_expired", statusCode: 409 });
  };
  harness.setPrepareAgentSource(expired);
  harness.setReconcile(async (plan, options) => {
    assert.equal(plan.landing_unit.repo_root, "/tmp/retained-review-checkout");
    assert.deepEqual(options, { afterMergeOnly: true });
    acquisitions += 1;
    harness.setFacts({ pull_request: "merged", review_packet: "merge-ready", operating_evidence: "ready" });
    harness.setProjection({ complete: false, gate: null, next_action: "draft-finalization",
      state: "finalization-draft-required", summary: "Review the recorded results." });
    return { projection: { state: "finalization-draft-required" }, executed_actions: ["acquire-operating-evidence"] };
  });
  const service = createDeliveryArtWorkSessionService({
    controller: harness.controller, store: harness.store,
    sourceCredentials: { ensureSourceCredential: expired, withSourceLease: expired, stopSourceCredential: expired },
  });
  const request = {
    action: "continue", callerId: original.caller_id, operatorId: original.operator.id, workItemId: "963",
    command: { command_id: "work-session-command:case:merged-evidence", expected_session_revision: original.updated_at },
  };
  harness.setFacts({ pull_request: "open", review_packet: "merge-ready" });
  await assert.rejects(service.execute(request), { code: "platform_source_intent_expired" });
  assert.equal(harness.store.readCommandRecord(request.command.command_id), null);
  harness.setFacts({ pull_request: "merged", review_packet: "merge-ready", operating_evidence: "required" });
  const recorded = await service.execute(request);
  assert.equal(recorded.next_action.code, "draft-finalization");
  assert.equal(recorded.facts.operating_evidence, "ready");
  assert.equal(recorded.source_authorization.intent_ref, priorBinding.source_intent_ref);
  assert.deepEqual(harness.store.readArtifact(original, "artifacts/source-intent.json"), priorBinding);
  assert.equal((await service.execute(request)).replayed, true);
  assert.equal(acquisitions, 1);
  assert.equal(sourceRequests, 1);
  assert.equal(harness.ownedWorktreeCreates(), 0);
});

test("the reviewed verifier is bound to the exact original merge and deduplicated by the existing Work Session command", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-reviewed-operating-binding-"));
  t.after(() => rm(root, { recursive: true }));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  await harness.controller.start("963", { decision: architectureBoundDecision(["work-item-963"]) });
  const original = harness.store.readByAlias("work-item-963");
  const request = { action: "continue", callerId: original.caller_id, operatorId: original.operator.id, workItemId: "963",
    command: { command_id: "work-session-command:reviewed-operating-binding", expected_session_revision: original.updated_at } };
  const pullRequest = { base_ref: "main", state: "merged",
    head_commit: "0a713fe77eb034dc570886db31b4418e1aa672f5", merge_commit: "de3df94439f1741954087ec5f5718b098d10cf12",
    url: "https://github.com/mfshaf7/operator-orchestration-service/pull/433" };
  const packet = durableMergeReadyPacket(original, pullRequest);
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, packet);
  harness.relocate("/tmp/retained-review-checkout");
  harness.setPullRequest(pullRequest);
  const operatingCases = ["cases-b17cb044-3324-4788-8202-9e2dfc18947a", "cases-bc81236b-2c49-4aff-9a1f-d211ee142c79"]
    .map(id => ({id, fidelity:"sandbox-runtime"}));
  const facts = { pull_request:"merged", review_packet:"merge-ready", operating_evidence:"required" };
  const reviewed = reviewedOperatingVerification({ ownerRepo: original.owner_repo, pullRequest, operatingCases,
    packetDigest: packet.integrity.content_digest });
  assert.ok(reviewed);
  assert.equal(reviewedOperatingVerification({ ownerRepo: original.owner_repo, operatingCases, packetDigest: packet.integrity.content_digest,
    pullRequest:{ ...pullRequest, merge_commit: "e".repeat(40) } }), null);
  harness.setOperatingVerification(reviewed);
  harness.setFacts(facts);
  harness.setProjection({ complete:false, gate:null, next_action:"acquire-operating-evidence",
    state:"operating-evidence-acquisition-required", summary:"Verify operating evidence." });
  let runs = 0;
  harness.setReconcile(async (_plan, options) => {
    assert.deepEqual(options, { afterMergeOnly:true, reviewedVerificationDigest:reviewed.digest });
    runs++;
    harness.setFacts({ ...facts, operating_evidence: "ready" });
    harness.setProjection({ complete:false, gate:null, next_action:"draft-finalization", state:"finalization-draft-required",
      summary:"Review the recorded results." });
    return { projection:{ state:"finalization-draft-required" }, executed_actions:["acquire-operating-evidence"] };
  });
  const denied = async () => assert.fail("Verification must not issue, lease or stop source credentials.");
  const service = createDeliveryArtWorkSessionService({ controller:harness.controller, store:harness.store,
    sourceCredentials:{ ensureSourceCredential:denied, withSourceLease:denied, stopSourceCredential:denied } });
  assert.deepEqual((await service.read(request)).operating_verification, reviewed);
  await assert.rejects(service.execute(request), { code:"delivery_art_operating_verifier_binding_changed" });
  await assert.rejects(service.execute({ ...request, command: { ...request.command, reviewed_verification_digest: "sha256:" + "f".repeat(64) } }),
    { code:"delivery_art_operating_verifier_binding_changed" });
  assert.equal(harness.store.readCommandRecord(request.command.command_id), null);
  const approved = { ...request, command:{ ...request.command, reviewed_verification_digest: reviewed.digest } };
  assert.equal((await service.execute(approved)).next_action.code, "draft-finalization");
  assert.equal((await service.execute(approved)).replayed, true);
  assert.deepEqual(harness.store.readArtifact(original, original.artifacts.review_packet_file), packet);
  assert.equal(runs, 1);
});

test("recovery preserves merge-ready evidence when post-merge operating evidence is invalid", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-operating-evidence-recovery-"));
  const architecture = architecturePacket("a");
  const harness = createHarness(root, { architectureArtifact: architecture });
  const decision = architectureBoundDecision(["work-item-963"]);
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  const pullRequest = {
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  };
  const packet = durableMergeReadyPacket(original, pullRequest);
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, packet);
  harness.relocate("/tmp/oos-work-operating-evidence-recovery");
  harness.setPullRequest(pullRequest);
  harness.setFacts({
    operating_evidence: "invalid",
    pull_request: "merged",
    review_packet: "merge-ready",
    source: "pushed",
  });
  harness.setProjection({
    complete: false,
    gate: null,
    next_action: "acquire-operating-evidence",
    state: "operating-evidence-retry-required",
    summary: "Post-merge operating evidence failed; retry the exact bounded acquisition after its reported cause is repaired.",
  });
  const recovery = {
    mode: "archive-merged-evidence",
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the merged attempt while preserving its packet before a reviewed operating-evidence repair.",
    pull_request: {
      url: pullRequest.url,
      head_commit: pullRequest.head_commit,
      merge_commit: pullRequest.merge_commit,
    },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });

  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.recovery_receipt.mode, "archive-merged-evidence");
  assert.equal(result.recovery_receipt.missing_premerge_review_packet, false);
  assert.deepEqual(result.recovery_receipt.preserved_review_packet, {
    content_digest: packet.integrity.content_digest,
    custody_uri: packet.custody.uri,
    status: "merge-ready",
  });
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("recovery preserves merge-ready evidence when operating acquisition was interrupted before a result", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-interrupted-operating-evidence-recovery-"));
  const architecture = architecturePacket("a");
  const harness = createHarness(root, { architectureArtifact: architecture });
  const decision = architectureBoundDecision(["work-item-963"]);
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  const pullRequest = {
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  };
  const packet = durableMergeReadyPacket(original, pullRequest);
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, packet);
  harness.relocate("/tmp/oos-work-interrupted-operating-evidence-recovery");
  harness.setPullRequest(pullRequest);
  harness.setFacts({
    operating_evidence: "required",
    pull_request: "merged",
    review_packet: "merge-ready",
    source: "not-required",
  });
  harness.setProjection({
    complete: false,
    gate: null,
    next_action: "acquire-operating-evidence",
    state: "operating-evidence-acquisition-required",
    summary: "The merged Landing Unit must acquire its owned operating-ready cases before finalization.",
  });
  const recovery = {
    mode: "archive-merged-evidence",
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the interrupted merged attempt before a reviewed operating-evidence verifier repair.",
    pull_request: {
      url: pullRequest.url,
      head_commit: pullRequest.head_commit,
      merge_commit: pullRequest.merge_commit,
    },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });

  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.recovery_receipt.mode, "archive-merged-evidence");
  assert.equal(result.recovery_receipt.missing_premerge_review_packet, false);
  assert.deepEqual(result.recovery_receipt.preserved_review_packet, {
    content_digest: packet.integrity.content_digest,
    custody_uri: packet.custody.uri,
    status: "merge-ready",
  });
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("unmerged architecture recovery retains source and starts a distinct replacement session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-unmerged-recovery-"));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  const decision = architectureBoundDecision(["work-item-963"]);
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  const head = "c".repeat(40);
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setSourceArchitecture(architecturePacket("b"));
  harness.setPullRequest({ state: "missing" });
  harness.setPristineSource({
    changed_files: [],
    local_branch_head: head,
    pristine: false,
    pull_request: { state: "missing" },
    reasons: ["worktree-head-advanced", "local-branch-head-advanced"],
    remote_branch_head: null,
    worktree_head: head,
    worktree_present: true,
  });
  const recovery = {
    mode: "archive-unmerged",
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the unmerged superseded session while retaining its local source.",
    pull_request: null,
    source: { local_branch_head: head, worktree_head: head },
  };

  const result = await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  });
  assert.equal(result.state, "recovery-recorded");
  assert.equal(result.recovery_receipt.source_proof.pull_request_state, "missing");
  assert.equal(result.recovery_receipt.source_proof.remote_branch_head, null);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  assert.deepEqual(
    harness.store.readRecoveryReceiptBySessionId(original.session_id),
    result.recovery_receipt,
  );
  assert.deepEqual((await harness.controller.recover("963", {
    operatorId: original.operator.id,
    recovery,
  })).recovery_receipt, result.recovery_receipt);

  decision.landing_unit.branch = "feature/963-current-architecture";
  const missingSupersession = await harness.controller.start("963", { decision });
  assert.equal(missingSupersession.state, "blocked");
  assert.equal(
    missingSupersession.configured_path.blockers.some((entry) =>
      entry.code ===
        "delivery_art_work_session_recovery_supersession_required"),
    true,
  );
  decision.landing_unit.supersedes_recoveries = [{
    landing_unit_id: original.landing_unit_id,
    recovery_receipt_id: result.recovery_receipt.receipt_id,
    session_id: original.session_id,
  }];
  const replacement = await harness.controller.start("963", { decision });
  assert.equal(
    replacement.session_id,
    "work-session:delivery-958:delivery-958-work-item-963:r1",
  );
  assert.equal(harness.store.readRecoveredSessionBySessionId(original.session_id).session_id, original.session_id);
});

test("unmerged recovery rejects remote or dirty source and mismatched heads", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-unmerged-denied-"));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  await harness.controller.start("963", {
    decision: architectureBoundDecision(["work-item-963"]),
  });
  const original = harness.store.readByAlias("work-item-963");
  const head = "c".repeat(40);
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPullRequest({ state: "missing" });
  harness.setPristineSource({
    changed_files: [], local_branch_head: head, pristine: false,
    pull_request: { state: "missing" }, remote_branch_head: null,
    worktree_head: head, worktree_present: true,
  });
  const recovery = {
    mode: "archive-unmerged", session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive superseded local work after proving no remote publication.",
    pull_request: null,
    source: { local_branch_head: head, worktree_head: head },
  };
  for (const source of [
    { remote_branch_head: head },
    { changed_files: ["src/changed.js"] },
    { worktree_head: "d".repeat(40) },
    { worktree_present: false },
  ]) {
    harness.setPristineSource(source);
    await assert.rejects(
      harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
      (error) => error.code === "delivery_art_work_session_recovery_source_mismatch",
    );
    harness.setPristineSource({
      changed_files: [], remote_branch_head: null,
      worktree_head: head, worktree_present: true,
    });
  }
  harness.setPullRequest({ state: "open" });
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_source_mismatch",
  );
  assert.equal(harness.store.readRecoveryReceiptBySessionId(original.session_id), null);
});

test("a recovered session without its durable receipt fails closed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recovery-torn-"));
  const harness = createHarness(root);
  await harness.controller.start("963", { decision: acceptedDecision() });
  const session = harness.store.readByAlias("work-item-963");
  const recoveredDirectory = harness.store.recoveredSessionDirectory(
    session.session_id,
  );
  await mkdir(path.dirname(recoveredDirectory), { recursive: true });
  await rename(
    path.join(root, "sessions", encodeURIComponent(session.session_id)),
    recoveredDirectory,
  );

  await assert.rejects(
    harness.controller.preflight("963"),
    (error) =>
      error.code === "delivery_art_work_session_recovery_receipt_missing",
  );
});

test("recovery refuses mismatched PR truth and existing Review Packet evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recovery-denied-"));
  const harness = createHarness(root, { architectureArtifact: architecturePacket("a") });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPristineSource({ pristine: false, reasons: ["merged-source-activity"] });
  const original = harness.store.readByAlias("work-item-963");
  const recovery = {
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the incomplete merged session before a new reviewed Landing Unit.",
    pull_request: {
      url: "https://example.test/pr/1",
      head_commit: "c".repeat(40),
      merge_commit: "b".repeat(40),
    },
  };
  await assert.rejects(
    harness.controller.recover("963", {
      operatorId: original.operator.id,
      recovery: { ...recovery, session_revision: "2026-01-01T00:00:00.000Z" },
    }),
    (error) => error.code === "delivery_art_work_session_recovery_revision_mismatch",
  );
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_pr_mismatch",
  );
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);

  recovery.pull_request.head_commit = "a".repeat(40);
  harness.setPullRequest({
    base_ref: "release",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  });
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_pr_mismatch",
  );
  harness.setPullRequest({
    base_ref: "main",
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/1",
  });
  harness.store.writeArtifact(original, original.artifacts.review_packet_file, {
    status: "merge-ready",
  });
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_evidence_exists",
  );
  await assert.rejects(
    harness.controller.recover("963", {
      operatorId: original.operator.id,
      recovery: { ...recovery, mode: "archive-merged-evidence" },
    }),
    (error) =>
      error.code === "delivery_art_work_session_recovery_review_packet_invalid",
  );
  assert.equal(harness.store.readRecoveryReceiptBySessionId(original.session_id), null);
});

test("recovery refuses closed ART work and existing readiness evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recovery-closed-"));
  const live = continuation();
  const continuationByWorkItemId = { "work-item-963": live };
  const harness = createHarness(root, {
    architectureArtifact: architecturePacket("a"),
    continuationByWorkItemId,
  });
  const decision = acceptedDecision();
  decision.architecture = {
    required: true,
    artifact_location: {
      repo: "operator-orchestration-service",
      relative_path: ".art/architecture.json",
    },
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  await harness.controller.start("963", { decision });
  const original = harness.store.readByAlias("work-item-963");
  harness.setCurrentArchitecture(architecturePacket("b"));
  harness.setPristineSource({ pristine: false, reasons: ["merged-source-activity"] });
  const recovery = {
    session_id: original.session_id,
    session_revision: original.updated_at,
    reason: "Archive the incomplete merged session before reviewed replacement work.",
    pull_request: {
      url: "https://example.test/pr/1",
      head_commit: "a".repeat(40),
      merge_commit: "b".repeat(40),
    },
  };
  live.continuation_context.target_item.status = "done";
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_target_invalid",
  );
  live.continuation_context.target_item.status = "in-progress";
  harness.store.writeArtifact(original, original.artifacts.readiness_receipt_file, {
    status: "ready",
  });
  await assert.rejects(
    harness.controller.recover("963", { operatorId: original.operator.id, recovery }),
    (error) => error.code === "delivery_art_work_session_recovery_evidence_exists",
  );
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);
});

test("work-session projections keep the source observation shape stable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-source-shape-"));
  const harness = createHarness(root);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-work-source-shape");
  const started = await harness.controller.status("963");

  assert.equal(started.source.upstream_commit, null);
});

test("work start accepts an API decision object and binds decision drafts to the caller", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-controller-api-"));
  const harness = createHarness(root);
  const drafted = await harness.controller.start("963", {
    operatorId: "operator:console-user",
  });

  assert.equal(drafted.decision_draft.operator.id, "operator:console-user");
  assert.equal(drafted.session_revision, null);
  const accepted = acceptedDecision();
  accepted.operator.id = "operator:console-user";
  const started = await harness.controller.start("963", {
    decision: accepted,
  });

  assert.equal(started.state, "implementation-ready");
  assert.equal(typeof started.session_revision, "string");
  assert.equal(
    harness.store.readByAlias("work-item-963").operator.id,
    "operator:console-user",
  );
});

test("the recorded Technical Plan binds the exact source group through preparation and start", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recorded-plan-"));
  const covered = ["work-item-963", "work-item-965"];
  const architecture = architecturePacket("d", covered);
  const harness = createHarness(root, { architectureArtifact: architecture, covered });
  harness.setSourceArchitecture(null);

  const drafted = await harness.controller.start("963");
  const draft = drafted.decision_draft;
  assert.deepEqual(draft.covered_work_item_ids, covered);
  assert.equal(draft.landing_unit.id, "delivery-958-work-item-963");
  assert.equal(draft.landing_unit.decision, "feature_single_landing_unit");
  assert.deepEqual(draft.architecture, {
    required: true,
    artifact_location: { recorded_artifact_digest: architecture.integrity.content_digest },
  });
  assert.equal(drafted.configured_path.architecture.required, true);

  const decision = acceptedDecision(covered);
  decision.architecture = draft.architecture;
  decision.landing_unit = {
    ...decision.landing_unit,
    id: draft.landing_unit.id,
    decision: draft.landing_unit.decision,
  };
  decision.human_gate_work_item_ids.security_acceptance = [];
  const source = await harness.controller.prepareSourceCredential("963", {
    callerId: decision.caller_id,
    operatorId: decision.operator.id,
    decision,
  });
  assert.deepEqual(source.proof.decision.architecture, draft.architecture);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  const started = await harness.controller.start("963", { decision });
  assert.equal(started.state, "implementation-ready");
  const session = harness.store.readByAlias("work-item-965");
  assert.deepEqual(session.covered_work_item_ids, covered);
  assert.deepEqual(harness.store.readArtifact(session, session.architecture.artifact_file), architecture);
});

test("recorded plan work start rejects stale, partial, and unbound decisions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-recorded-plan-scope-"));
  const covered = ["work-item-963", "work-item-965"];
  const architecture = architecturePacket("d", covered);
  const harness = createHarness(root, { architectureArtifact: architecture, covered });

  const partial = acceptedDecision();
  const unbound = await harness.controller.start("963", { decision: partial });
  assert.ok(unbound.configured_path.blockers.some(({ code }) => code === "architecture-binding-required"));

  partial.architecture = {
    required: true,
    artifact_location: { recorded_artifact_digest: architecture.integrity.content_digest },
  };
  const mismatched = await harness.controller.start("963", { decision: partial });
  assert.ok(mismatched.configured_path.blockers.some(({ code }) => code === "delivery_art_work_session_landing_unit_mismatch"));

  const stale = acceptedDecision(covered);
  stale.architecture = {
    required: true,
    artifact_location: { recorded_artifact_digest: `sha256:${"e".repeat(64)}` },
  };
  const replaced = await harness.controller.start("963", { decision: stale });
  assert.ok(replaced.configured_path.blockers.some(({ code }) => code === "delivery_art_work_session_architecture_superseded"));
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("one Landing Unit can be resumed from every covered work-item alias", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-multi-"));
  const harness = createHarness(root, {
    covered: ["work-item-963", "work-item-965"],
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(
    decisionPath,
    `${JSON.stringify(acceptedDecision(["work-item-963", "work-item-965"]), null, 2)}\n`,
  );
  await harness.controller.start("963", { decisionPath });
  assert.equal(
    harness.store.readByAlias("work-item-965").landing_unit_id,
    "delivery-958-work-item-963",
  );
});

test("work start admits a dependency wholly ordered inside one exact Landing Unit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-internal-dependency-"));
  const workItemIds = ["work-item-963", "work-item-965"];
  const architecture = architecturePacket("d", workItemIds);
  architecture.architecture.work_item_execution_plan.find(
    (entry) => entry.work_item_id === "work-item-965",
  ).start_after_work_item_ids = ["work-item-963"];
  const harness = createHarness(root, {
    architectureArtifact: architecture,
    continuationByWorkItemId: {
      "work-item-965": dependencyBlockedContinuation(
        "work-item-965",
        [963],
      ),
    },
    covered: workItemIds,
  });

  const started = await harness.controller.start("965", {
    decision: architectureBoundDecision([...workItemIds].reverse()),
  });

  assert.equal(started.state, "implementation-ready");
  assert.equal(
    harness.store.readByAlias("work-item-965").landing_unit_id,
    "delivery-958-work-item-963",
  );
});

test("selected work status identifies the missing iteration, prerequisite and held parent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-before-start-"));
  const unscheduled = continuation("work-item-963", "new");
  Object.assign(unscheduled.continuation_context.target_item, {
    ready_contract_satisfied: false,
    ready_contract_missing_fields: ["Iteration"],
  });
  const waiting = dependencyBlockedContinuation("work-item-965", [963]);
  const deferred = continuation("work-item-966", "new");
  deferred.continuation_context.parent_chain = [{ id: 962, type: "Feature", status: "parked" }];
  const { controller } = createHarness(root, {
    continuationByWorkItemId: { "work-item-963": unscheduled, "work-item-965": waiting, "work-item-966": deferred },
  });
  assert.equal((await controller.status("963")).next_action.code, "work-planning-required");
  const dependency = (await controller.status("965")).next_action;
  assert.equal(dependency.code, "work-prerequisites-review-required");
  assert.deepEqual(dependency.inputs, { work_item_id: "work-item-963" });
  const hold = (await controller.status("966")).next_action;
  assert.equal(hold.code, "work-scope-held");
  assert.deepEqual(hold.inputs, { work_item_id: "work-item-962" });
  assert.equal((await controller.start("966")).state, "blocked");
});

test("an existing session reads a new parent hold before advancing source", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-session-hold-"));
  const current = continuation("work-item-963");
  const { controller, store } = createHarness(root, {
    continuationByWorkItemId: { "work-item-963": current },
  });
  const started = await controller.start("963", { decision: acceptedDecision() });
  assert.ok(started.session_id);
  current.continuation_context.parent_chain = [{ id: 958, type: "Epic", status: "blocked" }];
  const projected = await controller.status("963");
  assert.equal(projected.next_action.code, "work-scope-held");
  const paused = await controller.continue("963");
  assert.equal(paused.next_action.code, "work-scope-held");
  assert.equal(store.readByAlias("work-item-963").session_id, started.session_id);
});

test("a dependency-blocked item cannot draft an unbound work session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-unbound-dependency-"));
  const harness = createHarness(root, {
    continuationByWorkItemId: {
      "work-item-965": dependencyBlockedContinuation(
        "work-item-965",
        [963],
      ),
    },
  });

  const blocked = await harness.controller.start("965");
  assert.equal(blocked.state, "blocked");
  assert.equal(
    blocked.configured_path.blockers[0].code,
    "delivery_art_work_session_target_blocked",
  );
  assert.equal(harness.store.readByAlias("work-item-965"), null);
  await assert.rejects(stat(harness.store.decisionPath("work-item-965")), { code: "ENOENT" });
});

test("work start rejects dependency-blocked scope unless durable architecture proves it internal", async () => {
  const workItemIds = ["work-item-963", "work-item-965"];
  const cases = [
    {
      name: "external dependency",
      continuation: dependencyBlockedContinuation("work-item-965", [961]),
      configureArchitecture(architecture) {
        architecture.architecture.work_item_execution_plan.find(
          (entry) => entry.work_item_id === "work-item-965",
        ).start_after_work_item_ids = ["work-item-961"];
      },
    },
    {
      name: "missing dependency identity",
      continuation: dependencyBlockedContinuation(
        "work-item-965",
        [],
        { includeDependencyContext: false },
      ),
    },
    {
      name: "explicit blocker",
      continuation: dependencyBlockedContinuation(
        "work-item-965",
        [963],
        { explicitlyBlocked: true },
      ),
      configureArchitecture(architecture) {
        architecture.architecture.work_item_execution_plan.find(
          (entry) => entry.work_item_id === "work-item-965",
        ).start_after_work_item_ids = ["work-item-963"];
      },
    },
    {
      name: "architecture ordering mismatch",
      continuation: dependencyBlockedContinuation("work-item-965", [963]),
    },
    {
      name: "self dependency",
      continuation: dependencyBlockedContinuation("work-item-965", [965]),
      configureArchitecture(architecture) {
        architecture.architecture.work_item_execution_plan.find(
          (entry) => entry.work_item_id === "work-item-965",
        ).start_after_work_item_ids = ["work-item-965"];
      },
    },
    {
      name: "legacy architecture schema",
      expectedCode: "delivery_art_architecture_upgrade_required",
      continuation: dependencyBlockedContinuation("work-item-965", [963]),
      configureArchitecture(architecture) {
        architecture.schema_version = 2;
        architecture.architecture.work_item_execution_plan.find(
          (entry) => entry.work_item_id === "work-item-965",
        ).start_after_work_item_ids = ["work-item-963"];
      },
    },
  ];

  for (const [index, scenario] of cases.entries()) {
    const root = await mkdtemp(
      path.join(tmpdir(), `oos-work-internal-dependency-reject-${index}-`),
    );
    const architecture = architecturePacket(
      String(index + 1),
      workItemIds,
    );
    scenario.configureArchitecture?.(architecture);
    const harness = createHarness(root, {
      architectureArtifact: architecture,
      continuationByWorkItemId: {
        "work-item-965": scenario.continuation,
      },
      covered: workItemIds,
    });

    const blocked = await harness.controller.start("963", {
      decision: architectureBoundDecision(workItemIds),
    });
    assert.equal(blocked.state, "blocked", scenario.name);
    assert.equal(
      blocked.configured_path.blockers.some((entry) =>
        entry.code === (
          scenario.expectedCode ?? "delivery_art_work_session_target_blocked"
        )),
      true,
      scenario.name,
    );
    assert.equal(harness.store.readByAlias("work-item-963"), null);
  }
});

test("distinct valid Landing Unit ids retain distinct persisted session identities", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-session-identity-"));
  const store = createStore(root);
  const firstDecision = {
    ...acceptedDecision(),
    landing_unit: {
      ...acceptedDecision().landing_unit,
      id: "delivery-958-unit:one",
    },
  };
  const secondDecision = {
    ...acceptedDecision(["work-item-965"]),
    landing_unit: {
      ...acceptedDecision(["work-item-965"]).landing_unit,
      id: "delivery-958-unit-one",
    },
  };
  const first = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: firstDecision,
  });
  const second = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation("work-item-965"),
    decision: secondDecision,
  });

  store.writeSession(first);
  store.writeSession(second);

  assert.notEqual(first.session_id, second.session_id);
  assert.equal(store.readBySessionId(first.session_id).landing_unit_id, firstDecision.landing_unit.id);
  assert.equal(store.readBySessionId(second.session_id).landing_unit_id, secondDecision.landing_unit.id);
});

test("concurrent starts through different aliases execute one Landing Unit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-duplicate-"));
  let signalEvaluation, releaseEvaluation;
  const entered = new Promise(resolve => { signalEvaluation = resolve; });
  const held = new Promise(resolve => { releaseEvaluation = resolve; });
  const harness = createHarness(root, {
    covered: ["work-item-963", "work-item-965"],
    async beforeWorkStartEvaluation() { signalEvaluation(); await held; },
  });
  await harness.controller.start("963");
  await harness.controller.start("965");
  const firstPath = harness.store.decisionPath("work-item-963");
  const secondPath = harness.store.decisionPath("work-item-965");
  await writeFile(
    firstPath,
    `${JSON.stringify(acceptedDecision(["work-item-963", "work-item-965"]), null, 2)}\n`,
  );
  await writeFile(
    secondPath,
    `${JSON.stringify(acceptedDecision(["work-item-965", "work-item-963"]), null, 2)}\n`,
  );
  const first = harness.controller.start("963", { decisionPath: firstPath });
  try {
    await Promise.race([entered, first]);
    await assert.rejects(harness.controller.start("965", { decisionPath: secondPath }), {
      code: "delivery_art_work_session_locked",
    });
  } finally {
    releaseEvaluation();
    await first;
  }
  assert.equal(
    harness.store.readByAlias("work-item-963").session_id,
    harness.store.readByAlias("work-item-965").session_id,
  );
});

test("concurrent continuation through covered aliases serializes one session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-continue-alias-"));
  let releaseFirstAdmission;
  let signalFirstAdmission;
  const firstAdmissionEntered = new Promise((resolve) => {
    signalFirstAdmission = resolve;
  });
  const firstAdmissionRelease = new Promise((resolve) => {
    releaseFirstAdmission = resolve;
  });
  let admissionCalls = 0;
  const harness = createHarness(root, {
    covered: ["work-item-963", "work-item-965"],
    async repositoryAdmissionBarrier() {
      admissionCalls += 1;
      if (admissionCalls === 1) {
        signalFirstAdmission();
        await firstAdmissionRelease;
      }
    },
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(
    decisionPath,
    `${JSON.stringify(acceptedDecision(["work-item-963", "work-item-965"]), null, 2)}\n`,
  );
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");

  const firstContinuation = harness.controller.continue("963");
  await firstAdmissionEntered;
  const secondContinuation = harness.controller.continue("965");
  const secondResult = await Promise.allSettled([secondContinuation]);
  releaseFirstAdmission();
  const results = [
    ...(await Promise.allSettled([firstContinuation])),
    ...secondResult,
  ];

  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.code, "delivery_art_work_session_locked");
});

test("conflicting concurrent Landing Unit ids cannot create overlapping sessions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-overlap-"));
  const harness = createHarness(root, {
    covered: ["work-item-963", "work-item-965"],
  });
  await harness.controller.start("963");
  await harness.controller.start("965");
  const firstPath = harness.store.decisionPath("work-item-963");
  const secondPath = harness.store.decisionPath("work-item-965");
  const firstDecision = acceptedDecision(["work-item-963", "work-item-965"]);
  const secondDecision = {
    ...acceptedDecision(["work-item-965", "work-item-963"]),
    landing_unit: {
      ...acceptedDecision(["work-item-965", "work-item-963"]).landing_unit,
      id: "delivery-958-conflicting-unit",
    },
  };
  await writeFile(firstPath, `${JSON.stringify(firstDecision, null, 2)}\n`);
  await writeFile(secondPath, `${JSON.stringify(secondDecision, null, 2)}\n`);

  await Promise.allSettled([
    harness.controller.start("963", { decisionPath: firstPath }),
    harness.controller.start("965", { decisionPath: secondPath }),
  ]);

  const sessions = await readdir(path.join(root, "sessions"));
  assert.equal(sessions.length, 1);
  assert.equal(
    harness.store.readByAlias("work-item-963").session_id,
    harness.store.readByAlias("work-item-965").session_id,
  );
});

test("valid identifier names do not collide with inherited object properties", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-alias-name-"));
  const store = createStore(root);
  const decision = {
    ...acceptedDecision(),
    landing_unit: {
      ...acceptedDecision().landing_unit,
      id: "constructor",
    },
  };
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision,
  });

  store.writeSession(session);

  assert.equal(store.readByAlias("constructor").session_id, session.session_id);
});

test("canonical credentials resolve before session creation without bypassing other work-start gates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-prospective-credential-"));
  const harness = createHarness(root, { configuredPathSource: { identity: {
    agent_identity_id: "agent:gary", human_reviewer_id: "mfshaf7", state: "credential-required",
  } } });
  const value = await harness.controller.prepareSourceCredential("work-item-963", {
    callerId: "governance-operations-console", operatorId: "operator:workspace-owner", decision: acceptedDecision(),
  });
  assert.equal(value.session_id, null);
  assert.equal(value.subject.kind, "delivery");
  assert.equal(value.subject.work_item_ref, "work-item-963");
  assert.equal(value.fetched_base, "a".repeat(40));
  assert.equal(value.repository_id, 123);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  assert.equal(harness.ownedWorktreeCreates(), 0);
  assert.equal(harness.resolveBaseCalls().length, 0);
  await assert.rejects(readFile(harness.store.decisionPath("work-item-963")), { code: "ENOENT" });
});

test("canonical credential preparation retains real dirty-owner, branch, base and admission denials", async () => {
  for (const source of [
    { owner_repo: { name: "operator-orchestration-service", state: "dirty", changed_files: ["unrelated.txt"] } },
    { branch: { state: "occupied", name: "topic/already-present" } },
    { base: { state: "stale", fetched_commit: "a".repeat(40), ref: "origin/main" } },
    { admission: { state: "blocked", reason: "Owner not admitted", blocker_code: "owner-not-admitted" } },
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), "oos-credential-denied-"));
    const harness = createHarness(root, { configuredPathSource: source });
    await assert.rejects(harness.controller.prepareSourceCredential("work-item-963", {
      callerId: "governance-operations-console", operatorId: "operator:workspace-owner", decision: acceptedDecision(),
    }), { code: "delivery_art_source_credential_start_blocked" });
    assert.equal(harness.store.readByAlias("work-item-963"), null);
    assert.equal(harness.ownedWorktreeCreates(), 0);
  }
});

test("source credential intent binds the actual session and preserves its initial snapshot through ordinary progress", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-credential-session-"));
  const harness = createHarness(root);
  const args = { callerId: "governance-operations-console", operatorId: "operator:workspace-owner", decision: acceptedDecision() };
  const prospective = await harness.controller.prepareSourceCredential("work-item-963", args);
  await harness.controller.start("work-item-963", args);
  const record = { source_intent: { subject: prospective.subject }, proof: prospective.proof };
  const actual = await harness.controller.verifySourceCredential("work-item-963", { ...args, record });
  assert.equal(actual.session_id, harness.store.readByAlias("work-item-963").session_id);
  assert.equal(actual.source_start_digest, prospective.source_start_digest);
  assert.deepEqual(actual.subject, prospective.subject);
  const wrong = acceptedDecision(); wrong.landing_unit.branch = "topic/not-approved";
  await assert.rejects(harness.controller.verifySourceCredential("work-item-963", { ...args, decision: wrong, record }), { code: "delivery_art_source_credential_session_mismatch" });
});

test("ambiguous aliases and concurrent mutations fail closed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-ambiguous-"));
  const store = createStore(root);
  const first = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  store.writeSession(first);
  const second = {
    ...first,
    session_id: "work-session:delivery-958:delivery-958-work-item-963-second",
    landing_unit_id: "delivery-958-work-item-963-second",
    aliases: ["delivery-958-work-item-963-second", "work-item-963"],
  };
  store.writeSession(second);
  assert.throws(
    () => store.readByAlias("work-item-963"),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_alias_ambiguous",
  );
  await store.withLock("work-item-965", async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => store.withLock("work-item-965", async () => null),
        (error) =>
          error instanceof DeliveryArtWorkSessionStoreError &&
          error.code === "delivery_art_work_session_locked",
      );
    }
  });
});

test("locks recover when a restarted process reuses the recorded pid", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-reused-pid-lock-"));
  const store = createStore(root);
  const alias = "work-item-965";
  const lockPath = path.join(
    root,
    "locks",
    `${encodeURIComponent(alias)}.lock`,
  );
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify({
    pid: process.pid,
    process_start_marker: `${process.pid}:previous-process`,
    token: "stale-lock-token",
  })}\n`);

  let entered = false;
  await store.withLock(alias, async () => {
    entered = true;
  });

  assert.equal(entered, true);
  await assert.rejects(() => stat(lockPath), (error) => error.code === "ENOENT");
});

test("locks recover a zero-byte artifact left by abrupt termination", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-zero-byte-lock-"));
  const store = createStore(root);
  const alias = "work-item-965";
  const lockPath = path.join(
    root,
    "locks",
    `${encodeURIComponent(alias)}.lock`,
  );
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, "");
  const staleTime = new Date(Date.now() - 10_000);
  await utimes(lockPath, staleTime, staleTime);

  let entered = false;
  await store.withLock(alias, async () => {
    entered = true;
    assert.equal((await stat(lockPath)).isDirectory(), true);
  });

  assert.equal(entered, true);
  await assert.rejects(() => stat(lockPath), (error) => error.code === "ENOENT");
});

test("locks do not steal a fresh incomplete legacy lock", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-fresh-empty-lock-"));
  const store = createStore(root);
  const alias = "work-item-965";
  const lockPath = path.join(
    root,
    "locks",
    `${encodeURIComponent(alias)}.lock`,
  );
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, "");

  await assert.rejects(
    () => store.withLock(alias, async () => null),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_locked" &&
      error.details?.state === "initializing",
  );
  assert.equal((await stat(lockPath)).size, 0);
});

test("concurrent recovery cannot delete a newly acquired lock", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-lock-recovery-race-"));
  const firstStore = createStore(root);
  const secondStore = createStore(root);
  const alias = "work-item-965";
  const lockPath = path.join(
    root,
    "locks",
    `${encodeURIComponent(alias)}.lock`,
  );
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify({
    pid: 999_999_999,
    process_start_marker: "999999999:stale",
    token: "stale-lock-token",
  })}\n`);

  let markEntered;
  const entered = new Promise((resolve) => {
    markEntered = resolve;
  });
  let releaseOperation;
  const holdOperation = new Promise((resolve) => {
    releaseOperation = resolve;
  });
  const first = firstStore.withLock(alias, async () => {
    markEntered();
    await holdOperation;
  });
  await entered;

  await assert.rejects(
    () => secondStore.withLock(alias, async () => null),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_locked",
  );
  assert.equal((await stat(lockPath)).isDirectory(), true);

  releaseOperation();
  await first;
  await assert.rejects(() => stat(lockPath), (error) => error.code === "ENOENT");
});

test("corrupt coordination state and missing durable artifacts fail closed", async () => {
  const corruptRoot = await mkdtemp(path.join(tmpdir(), "oos-work-corrupt-"));
  const corruptStore = createStore(corruptRoot);
  const corruptSession = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  corruptStore.writeSession(corruptSession);
  await writeFile(
    path.join(
      corruptRoot,
      "sessions",
      encodeURIComponent(corruptSession.session_id),
      "session.json",
    ),
    "{not-json\n",
  );
  assert.throws(
    () => corruptStore.readByAlias("work-item-963"),
    (error) =>
      error instanceof DeliveryArtWorkSessionStoreError &&
      error.code === "delivery_art_work_session_state_corrupt",
  );

  const missingRoot = await mkdtemp(path.join(tmpdir(), "oos-work-missing-"));
  const harness = createHarness(missingRoot);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  const session = harness.store.readByAlias("work-item-963");
  await rm(
    harness.store.artifactPath(session, session.artifacts.work_start_file),
  );
  await assert.rejects(
    () => harness.controller.status("963"),
    (error) =>
      error.code === "delivery_art_work_session_artifact_missing" &&
      error.details.artifact === "work-start",
  );
});

test("a torn alias index does not hide a durable session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-index-recovery-"));
  const store = createStore(root);
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  store.writeSession(session);
  await writeFile(
    path.join(root, "index.json"),
    `${JSON.stringify({ aliases: {}, schema_version: 1 }, null, 2)}\n`,
  );
  assert.equal(store.readByAlias("work-item-963").session_id, session.session_id);
});

test("Security acceptance overrides merge until its recorded ART item closes", () => {
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  const action = deliveryArtWorkNextAction({
    artifactPaths: { evidence: "/tmp/evidence.json" },
    context: {
      projection: {
        complete: false,
        gate: "source-merge",
        next_action: null,
        state: "source-merge-approval-required",
        summary: "Source is merge-ready.",
      },
      pull_request: { state: "open", url: "https://example.test/pr/1" },
      repo_root: "/tmp/repo",
      session,
    },
    securityStatuses: ["in-progress"],
    workItemId: "work-item-963",
  });
  assert.equal(action.code, "security-acceptance-required");
  assert.match(action.command, /item continuation work-item-962/);
});

test("v3 transition gate overrides only the lifecycle boundary it owns", () => {
  const session = createDeliveryArtWorkSession({
    architectureFile: null,
    baseCommit: "a".repeat(40),
    continuation: continuation(),
    decision: acceptedDecision(),
  });
  const action = deliveryArtWorkNextAction({
    artifactPaths: { evidence: "/tmp/evidence.json" },
    context: {
      projection: {
        complete: false,
        gate: null,
        next_action: "operating-readiness-required",
        state: "operating-readiness-required",
        summary: "Merged source is ready for operating-readiness evaluation.",
      },
      pull_request: { state: "merged", url: "https://example.test/pr/1" },
      repo_root: "/tmp/repo",
      session,
      source: { state: "merged" },
    },
    pendingArchitectureGate: {
      gate: {
        authority_owner_repo: "security-architecture",
        authority_work_item_id: "work-item-1026",
        blocked_transition: "before_operating_ready",
        evidence_requirement: "Approve the exact conformance evidence.",
      },
      status: "in-progress",
    },
    workItemId: "work-item-963",
  });

  assert.equal(action.code, "architecture-human-gate-required");
  assert.equal(action.inputs.work_item_id, "work-item-1026");
  assert.equal(action.authority, "security-architecture");
  assert.match(action.command, /item continuation work-item-1026/);
});

test("work merge advances only an exact merge-ready pull request", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-merge-"));
  const harness = createHarness(root);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");
  harness.setPullRequest({
    base_ref: "main",
    head_commit: "a".repeat(40),
    merge_commit: null,
    review: {
      approved: true,
      required_reviewer_id: "mfshaf7",
      reviewed_head_commit: "a".repeat(40),
      state: "approved",
    },
    state: "open",
    url: "https://example.test/pr/1",
  });
  harness.setProjection({
    complete: false,
    gate: "source-merge",
    next_action: null,
    state: "source-merge-approval-required",
    summary: "Source is merge-ready.",
  });

  const merged = await harness.controller.merge("963");

  assert.equal(merged.pull_request.state, "merged");
  assert.equal(merged.pull_request.merge_commit, "b".repeat(40));
  assert.equal(merged.next_action.code, "draft-finalization");
});

test("work merge remains at the existing review gate without exact-head approval", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-review-blocked-"));
  const harness = createHarness(root);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");
  harness.setPullRequest({
    base_ref: "main",
    head_commit: "a".repeat(40),
    merge_commit: null,
    review: {
      approved: false,
      required_reviewer_id: "mfshaf7",
      reviewed_head_commit: "c".repeat(40),
      state: "stale",
    },
    state: "open",
    url: "https://example.test/pr/1",
  });
  harness.setProjection({
    complete: false,
    gate: "source-merge",
    next_action: null,
    state: "source-merge-approval-required",
    summary: "Source is merge-ready.",
  });

  const status = await harness.controller.status("963");
  assert.equal(status.next_action.code, "pull-request-review-required");
  await assert.rejects(
    () => harness.controller.merge("963"),
    (error) => error.code === "delivery_art_work_session_merge_not_ready",
  );
});

test("work merge fails before source authority outside the merge gate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-merge-blocked-"));
  const harness = createHarness(root);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");

  await assert.rejects(
    () => harness.controller.merge("963"),
    (error) => error.code === "delivery_art_work_session_merge_not_ready",
  );
});

test("explicit closeout retires local coordination only after ART close succeeds", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-close-"));
  const harness = createHarness(root);
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await assert.rejects(
    () => harness.controller.close("963"),
    (error) => error.code === "delivery_art_work_session_closeout_not_ready",
  );
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);
  harness.relocate("/tmp/oos-worktree");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });
  const closed = await harness.controller.close("963");
  assert.equal(closed.state, "closed", JSON.stringify(closed, null, 2));
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("whole-Landing-Unit closeout retains every alias after a partial failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-close-partial-unit-"));
  const workItemIds = ["work-item-963", "work-item-965"];
  const harness = createHarness(root, {
    closeOutcomes: [
      {
        closeout: {
          completed: [{ status: "done", work_item_id: "work-item-963" }],
          covered_work_item_ids: workItemIds,
          failed: [{ work_item_id: "work-item-965" }],
          parent_closeouts: [],
          skipped_work_items: [],
          state: "partial_failure",
        },
        complete: false,
        next_action: {
          authority: "operator-orchestration-service",
          code: "landing-unit-closeout-retry-required",
          reason: "Retry the incomplete Landing Unit closeout.",
        },
      },
      {
        closeout: {
          completed: [{ status: "done", work_item_id: "work-item-965" }],
          covered_work_item_ids: workItemIds,
          failed: [],
          parent_closeouts: [],
          skipped_work_items: [{
            reason: "already_closed",
            status: "done",
            work_item_id: "work-item-963",
          }],
          state: "complete",
        },
        complete: true,
      },
    ],
    covered: workItemIds,
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(
    decisionPath,
    `${JSON.stringify(acceptedDecision(workItemIds), null, 2)}\n`,
  );
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });

  const partial = await harness.controller.close("965");
  assert.equal(partial.state, "closeout-required");
  assert.equal(partial.closeout.state, "partial_failure");
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);
  assert.notEqual(harness.store.readByAlias("work-item-965"), null);

  const closed = await harness.controller.close("963");
  assert.equal(closed.state, "closed");
  assert.equal(closed.closeout.state, "complete");
  assert.equal(harness.closeCalls(), 2);
  assert.equal(harness.store.readByAlias("work-item-963"), null);
  assert.equal(harness.store.readByAlias("work-item-965"), null);
});

test("activated close retains ambiguous resources and replays one terminal receipt", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-receipt-"));
  const harness = createHarness(root, { retirementActive: true });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  harness.relocate("/tmp/oos-worktree");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });

  const closed = await harness.controller.close("963");
  assert.equal(closed.state, "closed");
  assert.equal(
    closed.cleanup_receipt.outcome,
    "complete-with-retained-resources",
  );
  assert.equal(closed.cleanup_receipt.resources[0].outcome, "retained");
  const retainedManifest = harness.store.readCleanupManifestBySessionId(
    "work-session:delivery-958:delivery-958-work-item-963",
  );
  assert.equal(retainedManifest.cleanup.state, "complete");
  assert.equal(
    closed.cleanup_receipt.manifest.content_digest,
    artifactContentDigest(retainedManifest),
  );
  assert.equal(harness.store.readByAlias("work-item-963"), null);

  const replay = await harness.controller.close("963");
  assert.deepEqual(replay.cleanup_receipt, closed.cleanup_receipt);
  assert.equal(replay.next_action.code, "initiative-work-remains");
  const reopened = await harness.controller.status("963");
  assert.equal(reopened.session_id, null);
  assert.deepEqual(reopened.cleanup_receipt, closed.cleanup_receipt);
  assert.equal(reopened.next_action.code, replay.next_action.code);
});

async function readyToRetire(t) {
  const root = await mkdtemp(path.join(tmpdir(), "oos-close-interruption-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const harness = createHarness(root, { ownedResource: true, retirementActive: true });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, JSON.stringify(acceptedDecision()));
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  harness.setProjection({
    complete: false, gate: "art-closeout", next_action: null,
    state: "art-closeout-approval-required", summary: "Ready for explicit close.",
  });
  return harness;
}

for (const [method, after] of [
  ["writeCleanupManifest", false], ["writeCleanupManifest", true],
  ["writeCleanupReceipt", false], ["writeCleanupReceipt", true],
  ["removeSession", false], ["removeSession", true],
]) {
  test(`terminal cleanup resumes ${after ? "after" : "before"} ${method} without another deletion`, async t => {
    const { controller, store, sourceAdapter, closeCalls } = await readyToRetire(t);
    const original = store[method];
    const session = store.readByAlias("work-item-963");
    const sid = session.session_id;
    const calls = [];
    sourceAdapter.retireResource = async ({ resource }) => calls.push(resource.resource_id);
    store[method] = (...args) => {
      if (after) original(...args);
      throw new Error("simulated persistence interruption");
    };
    const first = await controller.close("963");
    store[method] = original;
    const reopened = createStore(store.root);
    const manifest = reopened.readCleanupManifestBySessionId(sid) ?? reopened.readResourceManifest(session);
    const prior = reopened.readCleanupReceiptBySessionId(sid);
    assert.equal(manifest.cleanup.state, "complete");
    const active = reopened.readByAlias("work-item-963");
    if (active) {
      assert.equal(first.state, "cleanup-blocked");
      assert.equal((await controller.status("963")).next_action.code, "cleanup-retry-required");
      assert.deepEqual(reopened.readResourceManifest(session), manifest);
    } else {
      assert.ok(prior);
      assert.equal((await controller.status("963")).state, "closed");
    }
    const done = await controller.close("963");
    assert.equal(done.state, "closed");
    assert.equal(closeCalls(), 1);
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls).size, 3);
    assert.deepEqual(reopened.readCleanupManifestBySessionId(sid), manifest);
    assert.equal(done.cleanup_receipt.manifest.content_digest, canonicalDigest(manifest));
    if (prior) assert.deepEqual(done.cleanup_receipt, prior);
    assert.deepEqual(reopened.readCleanupReceiptByAlias("work-item-963"), done.cleanup_receipt);
    assert.equal(reopened.readByAlias("work-item-963"), null);
  });
}

for (const step of ["ready", 0, 1, 2, 3, "complete"]) {
  for (const after of [false, true]) {
    test(`resume ${after ? "after" : "before"} saving resource result ${step} without repeating Git or ART`, async t => {
      const { controller, store, sourceAdapter, closeCalls } = await readyToRetire(t);
      const removed = new Set();
      const plan = sourceAdapter.planResourceRetirement;
      sourceAdapter.planResourceRetirement = async input => (await plan(input)).map(entry =>
        removed.has(entry.resource_id) ? { ...entry, outcome: "removed" } : entry);
      sourceAdapter.retireResource = async ({ resource }) => {
        assert.ok(!removed.has(resource.resource_id));
        removed.add(resource.resource_id);
      };
      const write = store.writeResourceManifest;
      store.writeResourceManifest = (session, manifest) => {
        const phase = manifest.cleanup.state;
        if (typeof step === "string" ? phase === step : phase === "running" && removed.size === step) {
          if (after) write(session, manifest);
          throw new Error("interrupted result acknowledgement");
        }
        return write(session, manifest);
      };
      const blocked = await controller.close("963");
      assert.equal(blocked.state, "cleanup-blocked");
      assert.equal(removed.size, step === "complete" ? 3 : step === "ready" ? 0 : step);
      store.writeResourceManifest = write;
      const result = await controller.close("963");
      assert.equal(result.state, "closed");
      assert.equal(removed.size, 3);
      assert.equal(closeCalls(), 1);
      assert.equal(result.cleanup_receipt.outcome, "complete");
    });
  }
}

test("an earlier interrupted terminal write recovers only when the resources match", async t => {
  const { controller, store } = await readyToRetire(t);
  const write = store.writeCleanupReceipt;
  store.writeCleanupReceipt = () => { throw new Error("lost write"); };
  await controller.close("963");
  store.writeCleanupReceipt = write;
  const session = store.readByAlias("work-item-963");
  const original = store.readCleanupManifestBySessionId(session.session_id);
  const old = { ...original, generation: original.generation + 1,
    cleanup: { ...original.cleanup, state: "running", last_error: "previous receipt write failed" } };
  const different = structuredClone(old);
  different.resources[0].locator.expected_head_commit = "c".repeat(40);
  store.writeResourceManifest(session, different);
  assert.equal((await controller.close("963")).state, "cleanup-blocked");
  assert.deepEqual(store.readResourceManifest(session), different);
  assert.deepEqual(store.readCleanupManifestBySessionId(session.session_id), original);
  store.writeResourceManifest(session, old);
  const result = await controller.close("963");
  assert.equal(result.state, "closed");
  assert.equal(result.cleanup_receipt.manifest.generation, original.generation);
});

test("partial cleanup never schedules an already removed resource again", async t => {
  const { controller, sourceAdapter, store } = await readyToRetire(t);
  const calls = [];
  sourceAdapter.retireResource = async ({ resource }) => {
    calls.push(resource.resource_type);
    if (calls.length === 2) throw new Error("retry branch");
  };
  assert.equal((await controller.close("963")).state, "cleanup-blocked");
  const session = store.readByAlias("work-item-963");
  assert.equal(store.readResourceManifest(session).resources[0].outcome, "removed");
  const prepare = sourceAdapter.prepareResourceRetirementExecution;
  sourceAdapter.prepareResourceRetirementExecution = async () => { throw new Error("lost connection"); };
  assert.equal((await controller.close("963")).state, "cleanup-blocked");
  assert.equal(store.readResourceManifest(session).resources[0].outcome, "removed");
  sourceAdapter.prepareResourceRetirementExecution = prepare;
  assert.equal((await controller.close("963")).state, "closed");
  assert.deepEqual(calls, ["git-worktree", "git-local-branch", "git-local-branch", "git-remote-branch"]);
});

test("partial cleanup failure remains retryable from cleanup-blocked", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-retry-"));
  const harness = createHarness(root, {
    ownedResource: true,
    retirementActive: true,
    retirementFailures: 1,
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });

  const blocked = await harness.controller.close("963");
  assert.equal(blocked.state, "cleanup-blocked");
  assert.equal(blocked.next_action.code, "cleanup-retry-required");
  assert.equal(blocked.cleanup.resources[0].outcome, "blocked");
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);

  const closed = await harness.controller.close("963");
  assert.equal(closed.state, "closed", JSON.stringify(closed, null, 2));
  assert.equal(closed.cleanup_receipt.outcome, "complete");
  assert.equal(closed.cleanup_receipt.resources[0].outcome, "removed");
  assert.equal(harness.store.readByAlias("work-item-963"), null);
});

test("cleanup execution handoff failure blocks before deletion and remains retryable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-handoff-retry-"));
  const harness = createHarness(root, {
    ownedResource: true,
    retirementActive: true,
    retirementPreparationFailures: 1,
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });

  const blocked = await harness.controller.close("963");
  assert.equal(blocked.state, "cleanup-blocked");
  assert.equal(blocked.next_action.code, "cleanup-retry-required");
  assert.equal(
    blocked.cleanup.resources.every((resource) => resource.outcome === "blocked"),
    true,
  );
  assert.match(
    blocked.cleanup.resources[0].last_error,
    /execution handoff failed/,
  );

  const closed = await harness.controller.close("963");
  assert.equal(closed.state, "closed", JSON.stringify(closed, null, 2));
  assert.equal(closed.cleanup_receipt.outcome, "complete");
});

test("resource retirement blocks when current PR truth differs from finalized evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-source-binding-"));
  const harness = createHarness(root, {
    ownedResource: true,
    retirementActive: true,
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });
  harness.setPullRequest({
    state: "merged",
    head_commit: "c".repeat(40),
    merge_commit: "d".repeat(40),
    url: "https://example.test/pr/2",
  });

  const blocked = await harness.controller.close("963");

  assert.equal(blocked.state, "cleanup-blocked");
  assert.equal(blocked.next_action.code, "cleanup-retry-required");
  assert.equal(
    blocked.cleanup.resources.every((resource) => resource.outcome === "blocked"),
    true,
  );
  assert.match(blocked.cleanup.resources[0].last_error, /current=https:\/\/example\.test\/pr\/2/);
  assert.notEqual(harness.store.readByAlias("work-item-963"), null);
});

test("resource retirement rejects a locally modified finalized Review Packet", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-packet-integrity-"));
  const harness = createHarness(root, {
    ownedResource: true,
    retirementActive: true,
  });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  harness.setProjection({
    complete: false,
    gate: "art-closeout",
    next_action: null,
    state: "art-closeout-approval-required",
    summary: "Finalized evidence is ready for explicit ART closeout.",
  });
  const session = harness.store.readByAlias("work-item-963");
  const packet = harness.store.readArtifact(
    session,
    session.artifacts.review_packet_file,
  );
  packet.landing_unit.repos[0].pr_url = "https://example.test/pr/2";
  harness.store.writeArtifact(session, session.artifacts.review_packet_file, packet);
  harness.setPullRequest({
    state: "merged",
    head_commit: "a".repeat(40),
    merge_commit: "b".repeat(40),
    url: "https://example.test/pr/2",
  });

  const blocked = await harness.controller.close("963");

  assert.equal(blocked.state, "cleanup-blocked");
  assert.match(
    blocked.cleanup.resources[0].last_error,
    /integrity or WGCF custody binding is invalid/,
  );
});

test("resource manifests cannot redirect cleanup outside the Landing Unit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-work-cleanup-binding-"));
  const harness = createHarness(root, { ownedResource: true });
  await harness.controller.start("963");
  const decisionPath = harness.store.decisionPath("work-item-963");
  await writeFile(decisionPath, `${JSON.stringify(acceptedDecision(), null, 2)}\n`);
  await harness.controller.start("963", { decisionPath });
  await harness.controller.continue("963");
  const session = harness.store.readByAlias("work-item-963");
  const manifest = harness.store.readResourceManifest(session);

  for (const mutate of [
    (candidate) => {
      candidate.resources[0].locator.repo = "workspace-governance";
    },
    (candidate) => {
      candidate.resources[1].locator.branch = "feature/unowned";
    },
    (candidate) => {
      candidate.resources[2].locator.remote = "untrusted";
    },
  ]) {
    const candidate = structuredClone(manifest);
    mutate(candidate);
    assert.throws(
      () => harness.store.writeResourceManifest(session, candidate),
      (error) =>
        error instanceof DeliveryArtWorkSessionStoreError &&
        error.code === "delivery_art_work_session_resource_manifest_mismatch",
    );
  }

  const replacement = {
    ...session,
    session_id: `${session.session_id}:r1`,
  };
  const replacementManifest = structuredClone(manifest);
  replacementManifest.session_id = replacement.session_id;
  for (const resource of replacementManifest.resources) {
    resource.locator.ownership_marker = replacement.session_id;
    if (resource.resource_type === "git-worktree") {
      resource.locator.workspace_relative_path =
        ".worktrees/delivery-958-work-item-963-r1/operator-orchestration-service";
    }
  }
  assert.equal(
    harness.store.writeResourceManifest(replacement, replacementManifest).session_id,
    replacement.session_id,
  );
});

test("closed history preserves distinct sessions, scoped reviews and a single mutation target", async t => {
  const { controller, store } = await readyToRetire(t);
  const current = store.readByAlias("work-item-963");
  const { cleanup_receipt: first } = await controller.close("963");
  const nextId = first.session_id + ":r2";
  const second = {
    ...first, session_id: nextId, receipt_id: "cleanup-receipt:" + nextId,
    protected_evidence_refs: ["openproject://work_packages/963", "wgcf://artifacts/delivery-art/sha256/" + "b".repeat(64)],
    finalized_at: new Date(Date.parse(first.finalized_at) - 10000).toISOString(),
    outcome: "complete-with-retained-resources",
    resources: first.resources.map(resource => ({ ...resource,
      retention_class: "policy-retained", ownership_provenance: "ambiguous",
      outcome: "retained", reason: "Retained by policy" })),
  };
  store.writeCleanupReceipt({ ...current, session_id: nextId }, second);
  const selected = await controller.status("963");
  assert.equal(selected.session_id, null);
  assert.equal(selected.landing_unit_id, null);
  assert.equal(selected.cleanup_receipt, undefined);
  assert.deepEqual(selected.cleanup_history, [second, first].map(({session_id, landing_unit_id, outcome, finalized_at}) =>
    ({session_id, landing_unit_id, outcome, finalized_at})));
  assert.throws(() => store.readCleanupReceiptsByAlias("work-item-963", "delivery-999"),
    { code: "delivery_art_work_session_cleanup_index_corrupt", statusCode: 503 });
  await assert.rejects(controller.close("963"), {code: "delivery_art_work_session_cleanup_alias_ambiguous", statusCode: 409});
  let lost = false;
  const service = createDeliveryArtWorkSessionService({
    controller, store, resolveArtifact: async ({reference}) => {
      const isSecond = reference.uri === second.protected_evidence_refs[1];
      if (isSecond && lost) throw new Error("registry unavailable");
      return { artifact: { artifact_type: "art_review_packet", status: "finalized", delivery_id: first.delivery_id,
        operator: {id: first.closed_by}, custody: {state: "durable"}, covered_work_item_ids: ["work-item-963","work-item-999"],
        landing_unit: {evidence_kind: "merged_pr", pr_url: "https://github.com/example/source/pull/" + (isSecond ? 2 : 1)},
        readiness: {level: "operating-ready"}, evidence: {tests:[{name:"Source tests", result:"pass"}]} } };
    },
  });
  const input = {callerId: current.caller_id, operatorId: current.operator.id, workItemId: "963"};
  const result = await service.read(input);
  assert.deepEqual(result.cleanup_history, selected.cleanup_history);
  assert.deepEqual(result.closed_review, {covered_work_item_ids:["work-item-963"],
    verification_recorded: true, passed_checks:["Source tests"],
    pull_request_urls: ["https://github.com/example/source/pull/2", "https://github.com/example/source/pull/1"]});
  assert.equal(result.source_authorization, undefined);
  lost = true;
  const partial = await service.read(input);
  assert.equal(partial.closed_review_unavailable, true);
  assert.equal(partial.closed_review.verification_recorded, false);
  assert.deepEqual(partial.closed_review.pull_request_urls, ["https://github.com/example/source/pull/1"]);
  assert.deepEqual(partial.closed_review.passed_checks, []);
  await assert.rejects(service.execute({...input, action: "close", command:{
    command_id:"work-session-command:close-ambiguous",expected_session_revision:current.updated_at,
  }}), {code:"delivery_art_work_session_not_started", statusCode:409});
  assert.deepEqual(store.readCleanupReceiptBySessionId(first.session_id), first);
  assert.deepEqual(store.readCleanupReceiptBySessionId(nextId), second);
});

test("a missing or misbound cleanup receipt never silently selects a different session", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-close-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore(root);
  const {controller} = await readyToRetire(t);
  const {cleanup_receipt: receipt} = await controller.close("963");
  const alias = "work-item-964";
  await store.writeCleanupReceipt({session_id:receipt.session_id, aliases:["work-item-963", alias]}, receipt);
  assert.throws(() => store.readCleanupReceiptsByAlias(alias), {code:"delivery_art_work_session_cleanup_index_corrupt"});
  const pathToIndex = path.join(root,"cleanup-receipts","index.json");
  for (const key of [receipt.session_id,receipt.session_id + ":r2"]) {
    await writeFile(pathToIndex, JSON.stringify({schema_version:1, aliases:{"work-item-963":[receipt.session_id,key]}}));
    assert.throws(() => store.readCleanupReceiptsByAlias("work-item-963"), {code:"delivery_art_work_session_cleanup_index_corrupt"});
  }
});
