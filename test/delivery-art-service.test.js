import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  architectureScopeFingerprint,
  artifactContentDigest,
  deliveryArtContentProjection,
  workStartScopeFingerprint,
} from "../src/delivery-art/contracts.js";
import { readClosedWorkReviews, readCompletedChildReviewLinks } from "../src/delivery-art/review-packet-completion.js";
import { canonicalStringify } from "../src/delivery-art/canonical-json.js";
import {
  createDeliveryArtArtifactService,
  DeliveryArtServiceError,
} from "../src/delivery-art/service.js";

const FIXTURE_DIR = fileURLToPath(
  new URL("../contracts/delivery-art/fixtures/", import.meta.url),
);
const CALLER_ID = "operator:workspace-owner";

function fixture(name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), "utf8"));
}

function artifactIdentifier(artifact) {
  return artifact.artifact_id ?? artifact.packet_id ?? artifact.receipt_id;
}

function sourceArtifactReference(artifact) {
  return {
    digest: artifact.integrity.content_digest,
    uri: artifact.custody.uri,
  };
}

function localCandidate(artifact, name, { supersedes = artifact.custody?.supersedes ?? null } = {}) {
  const candidate = structuredClone(artifact);
  candidate.custody = {
    backend: "local-filesystem",
    persisted_at: null,
    receipt_ref: null,
    state: "local-draft",
    supersedes,
    uri: `local://delivery-art/${name}.json`,
  };
  candidate.integrity.content_digest = artifactContentDigest(candidate);
  return candidate;
}

function architectureV2Candidate() {
  const packet = fixture("architecture-packet.valid.json");
  packet.schema_version = 2;
  packet.artifact_id = "architecture-packet:delivery-698-v2";
  delete packet.architecture.dependency_merge_dag;
  packet.architecture.work_dependency_graph = {
    nodes: ["work-item-801", "work-item-802"],
    edges: [
      {
        prerequisite_work_item_id: "work-item-801",
        dependent_work_item_id: "work-item-802",
      },
    ],
  };
  packet.architecture.landing_units = [
    {
      id: "delivery-698-contract",
      owner_repo: "workspace-governance",
      source_backed: true,
      covered_work_item_ids: ["work-item-801"],
    },
    {
      id: "delivery-698-implementation",
      owner_repo: "operator-orchestration-service",
      source_backed: true,
      covered_work_item_ids: ["work-item-802"],
    },
  ];
  packet.architecture.source_landing_graph = {
    nodes: ["delivery-698-contract", "delivery-698-implementation"],
    edges: [
      {
        prerequisite_landing_unit_id: "delivery-698-contract",
        dependent_landing_unit_id: "delivery-698-implementation",
      },
    ],
  };
  packet.architecture.required_human_gates = [
    {
      gate_id: "gate:security-source-merge",
      authority_work_item_id: "work-item-801",
      authority_owner_repo: "workspace-governance",
      affected_landing_unit_ids: ["delivery-698-implementation"],
      blocked_transition: "before_source_merge",
      evidence_requirement: "Bind the exact implementation review head.",
    },
  ];
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  return localCandidate(packet, "architecture-v2");
}

function architectureV3Candidate() {
  const packet = architectureV2Candidate();
  packet.schema_version = 3;
  packet.artifact_id = "architecture-packet:delivery-698-v3";
  packet.architecture.evidence_receipt_handoffs = [
    {
      handoff_id: "handoff:architecture-admission",
      producer: "workspace-governance",
      consumer: "operator-orchestration-service",
      producer_landing_unit_id: "delivery-698-contract",
      consumer_landing_unit_id: "delivery-698-implementation",
      producer_work_item_id: "work-item-801",
      consumer_work_item_id: "work-item-802",
      integration_point: "delivery architecture admission",
      artifact: "delivery architecture contract",
      acceptance: "schema-valid, scope-bound, and dependency-ordered",
    },
  ];
  delete packet.architecture.work_dependency_graph;
  packet.architecture.work_item_execution_plan = [
    {
      work_item_id: "work-item-801",
      start_after_work_item_ids: [],
      close_after_work_item_ids: [],
      emits_human_gate_ids: ["gate:security-source-merge"],
    },
    {
      work_item_id: "work-item-802",
      start_after_work_item_ids: ["work-item-801"],
      close_after_work_item_ids: [],
      emits_human_gate_ids: [],
    },
  ];
  packet.architecture.required_human_gates[0]
    .evidence_prerequisite_work_item_ids = [];
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  packet.integrity.content_digest = artifactContentDigest(packet);
  return packet;
}

function architectureV4Candidate() {
  const packet = architectureV3Candidate();
  packet.schema_version = 4;
  packet.artifact_id = "architecture-packet:delivery-698-v4";
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  packet.integrity.content_digest = artifactContentDigest(packet);
  return packet;
}

function architectureV5Candidate() {
  const packet = architectureV4Candidate();
  packet.schema_version = 5;
  packet.artifact_id = "architecture-packet:delivery-698-v5";
  for (const entry of packet.conformance_plan.cases) {
    entry.evidence_owner_landing_unit_id =
      entry.applies_to_work_item_ids.includes("work-item-801")
        ? "delivery-698-contract"
        : "delivery-698-implementation";
  }
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  packet.integrity.content_digest = artifactContentDigest(packet);
  return packet;
}

function architectureV6Candidate() {
  const packet = architectureV5Candidate();
  packet.schema_version = 6;
  packet.artifact_id = "architecture-packet:delivery-698-v6";
  packet.covered_work_item_ids.push("work-item-803");
  packet.architecture.descendant_owner_map.push({
    work_item_id: "work-item-803",
    work_item_type: "Enabler",
    owner_repo: "platform-engineering",
    parent_work_item_id: "work-item-801",
  });
  packet.architecture.landing_units.push({
    id: "delivery-698-platform",
    owner_repo: "platform-engineering",
    source_backed: true,
    covered_work_item_ids: ["work-item-803"],
  });
  packet.architecture.source_landing_graph.nodes.push("delivery-698-platform");
  packet.architecture.source_landing_graph.edges.push({
    prerequisite_landing_unit_id: "delivery-698-implementation",
    dependent_landing_unit_id: "delivery-698-platform",
  });
  packet.architecture.work_item_execution_plan.push({
    work_item_id: "work-item-803",
    start_after_work_item_ids: ["work-item-802"],
    close_after_work_item_ids: [],
    emits_human_gate_ids: [],
  });
  packet.architecture.required_human_gates[0].blocked_transition =
    "before_runtime_activation";
  packet.architecture.required_human_gates[0].affected_landing_unit_ids = [
    "delivery-698-platform",
  ];
  const oosRevision = packet.source_snapshot.repo_revisions.find(
    (entry) => entry.repo === "operator-orchestration-service",
  );
  packet.source_snapshot.repo_revisions.push({
    ...structuredClone(oosRevision),
    repo: "platform-engineering",
    commit: "c".repeat(40),
  });
  packet.architecture.runtime_activation_chains = [{
    chain_id: "activation:delivery-698",
    gate_id: "gate:security-source-merge",
    source_owner_repo: "operator-orchestration-service",
    source_activation_posture: "owner-source-change-required",
    source_activation_evidence: {
      repo: "operator-orchestration-service",
      revision: oosRevision.commit,
      path: "contracts/example/manifest.json",
      field: "runtime_activation",
      observed_value: false,
      observed_posture: "owner-source-change-required",
    },
    source_activation_landing_unit_id: "delivery-698-implementation",
    commissioning_landing_unit_ids: ["delivery-698-platform"],
  }];
  packet.conformance_plan.work_item_dimension_applicability.push({
    ...structuredClone(
      packet.conformance_plan.work_item_dimension_applicability.find(
        (entry) => entry.work_item_id === "work-item-802",
      ),
    ),
    work_item_id: "work-item-803",
  });
  for (const entry of packet.conformance_plan.cases) {
    if (entry.applies_to_work_item_ids.includes("work-item-802")) {
      entry.applies_to_work_item_ids.push("work-item-803");
    }
  }
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  packet.integrity.content_digest = artifactContentDigest(packet);
  return packet;
}

function architectureV6DraftInput({ status } = {}) {
  const packet = architectureV6Candidate();
  return {
    schema_version: 1,
    delivery_id: packet.delivery_id,
    covered_work_item_ids: packet.covered_work_item_ids,
    repo_revisions: packet.source_snapshot.repo_revisions,
    architecture: packet.architecture,
    conformance_plan: packet.conformance_plan,
    decision: {
      status: status ?? packet.decision.status,
      rationale: packet.decision.rationale,
    },
  };
}

function historicalProseArchitecture() {
  const packet = fixture("architecture-packet.valid.json");
  packet.architecture.runtime_boundaries =
    packet.architecture.runtime_boundaries.map((boundary) => ({
      allowed: ["Historical owner action retained exactly as recorded."],
      owner_repo: boundary.owner_repo,
      prohibited: ["Historical prohibited action retained exactly as recorded."],
    }));
  packet.scope_fingerprint = architectureScopeFingerprint(packet);
  packet.integrity.content_digest = artifactContentDigest(packet);
  return packet;
}

function offsetTimestamp(value, milliseconds) {
  return new Date(Date.parse(value) + milliseconds).toISOString();
}

function sourcePersistedAt(artifact) {
  if (artifact.artifact_type === "delivery_art_architecture_packet") {
    if (artifact.custody?.supersedes) {
      return "2026-08-08T10:07:00+08:00";
    }
    return "2026-08-08T10:06:00+08:00";
  }
  if (artifact.artifact_type === "delivery_art_work_start_record") {
    return "2026-08-08T10:11:00+08:00";
  }
  if (artifact.status === "merge-ready") {
    return "2026-08-08T11:16:00+08:00";
  }
  return "2026-08-08T11:33:00+08:00";
}

function durableEnvelope(artifactContent, contentDigest, resolution) {
  const artifact = structuredClone(artifactContent);
  const artifactUri =
    `wgcf://artifacts/delivery-art/sha256/${contentDigest.slice("sha256:".length)}`;
  const persistedAt = sourcePersistedAt(artifact);
  const token = contentDigest.slice("sha256:".length, "sha256:".length + 24);
  const receipt = {
    artifact_type: "delivery_art_custody_receipt",
    custody: {
      backend: "wgcf-receipt-ledger",
      persisted_at: offsetTimestamp(persistedAt, -1_000),
      state: "durable",
      supersedes: null,
      uri: "pending",
    },
    integrity: {
      algorithm: "sha256",
      canonicalization: "RFC8785",
      content_digest: `sha256:${"0".repeat(64)}`,
    },
    issuer: {
      implementation_ref: "f".repeat(40),
      owner_repo: "workspace-governance-control-fabric",
      service_identity_ref:
        "service-identity://workspace-governance-control-fabric/dev-integration",
    },
    receipt_id: `artifact-custody-receipt:${token}`,
    schema_version: 1,
    storage: {
      persisted_at: offsetTimestamp(persistedAt, -2_000),
      receipt_ref: `platform-storage://receipts/delivery-art-${token}`,
      runtime_owner: "platform-engineering",
    },
    subject: {
      artifact_id: artifactIdentifier(artifact),
      artifact_type: artifact.artifact_type,
      content_digest: contentDigest,
      delivery_id: artifact.delivery_id,
      registry_uri: artifactUri,
    },
  };
  receipt.integrity.content_digest = artifactContentDigest(receipt);
  receipt.custody.uri = [
    "wgcf://receipts/artifact-custody/",
    token,
    "-",
    receipt.integrity.content_digest.slice("sha256:".length),
    ".json",
  ].join("");

  artifact.integrity.content_digest = contentDigest;
  artifact.custody = {
    backend: "wgcf-artifact-registry",
    persisted_at: persistedAt,
    receipt_ref: {
      digest: receipt.integrity.content_digest,
      uri: receipt.custody.uri,
    },
    state: "durable",
    supersedes: artifactContent.custody?.supersedes ?? null,
    uri: artifactUri,
  };
  return {
    artifact,
    custody_receipt: receipt,
    registry: {
      artifact_ref: {
        digest: contentDigest,
        uri: artifactUri,
      },
      custody_receipt_ref: {
        digest: receipt.integrity.content_digest,
        uri: receipt.custody.uri,
      },
      generation: 1,
      resolution,
      state: "durable",
    },
  };
}

function createRegistry({ mutateResponse = null, registerError = null, enforceArchitectureLineage = false } = {}) {
  const records = new Map();
  const registrations = [];
  function latestArchitectureReference({ deliveryId, artifactId }) {
    const latest = [...records.values()].findLast(({ artifact }) =>
      artifact.artifact_type === "delivery_art_architecture_packet" &&
      artifact.delivery_id === deliveryId && artifact.artifact_id === artifactId);
    return latest?.registry.artifact_ref ?? null;
  }
  return {
    records,
    registrations,
    client: {
      async readLatestArchitectureReference(subject) {
        return structuredClone(latestArchitectureReference(subject));
      },
      async read({ contentDigest }) {
        const response = records.get(contentDigest);
        if (!response) {
          throw new DeliveryArtServiceError(
            "test_registry_not_found",
            "test registry record not found",
            404,
          );
        }
        return structuredClone({
          ...response,
          registry: { ...response.registry, resolution: "read" },
        });
      },
      async register({ artifactContent, contentDigest }) {
        registrations.push({
          artifactContent: structuredClone(artifactContent),
          contentDigest,
        });
        if (registerError) {
          throw registerError;
        }
        const existing = records.get(contentDigest);
        if (!existing && enforceArchitectureLineage && artifactContent.artifact_type === "delivery_art_architecture_packet") {
          const latest = latestArchitectureReference({ deliveryId: artifactContent.delivery_id, artifactId: artifactContent.artifact_id });
          if (canonicalStringify(latest) !== canonicalStringify(artifactContent.custody?.supersedes ?? null)) {
            throw new DeliveryArtServiceError("wgcf_artifact_registry_conflict", "The latest stored revision changed.", 409);
          }
        }
        const response = existing ?? durableEnvelope(artifactContent, contentDigest, "created");
        records.set(contentDigest, response);
        const replayable = existing
          ? { ...response, registry: { ...response.registry, resolution: "reused" } }
          : response;
        return mutateResponse
          ? mutateResponse(structuredClone(replayable))
          : structuredClone(replayable);
      },
    },
  };
}

function deliveryArtScopeProjection(deliveryRecordId, workItemRecordIds, overrides = {}) {
  const coveredIds = [...workItemRecordIds].sort((left, right) => left - right);
  const records = coveredIds.map((recordId) => ({
    id: recordId,
    initiative_root_id: deliveryRecordId,
    owner_repo: recordId === 803
      ? "platform-engineering"
      : recordId === 802
        ? "operator-orchestration-service"
        : "workspace-governance",
    parent_id: [802, 803].includes(recordId) ? 801 : 698,
    type: recordId === 802 ? "Defect" : "Enabler",
    ...overrides.records?.[recordId],
  }));
  return {
    covered_work_item_ids: coveredIds.map((recordId) => `work-item-${recordId}`),
    delivery_id: `delivery-${deliveryRecordId}`,
    records,
    relations: [
      ...(coveredIds.includes(801) && coveredIds.includes(802) ? [{
          from_work_item_id: "work-item-801",
          relation_type: "follows",
          to_work_item_id: "work-item-802",
        }] : []),
      ...(coveredIds.includes(802) && coveredIds.includes(803) ? [{
          from_work_item_id: "work-item-802",
          relation_type: "follows",
          to_work_item_id: "work-item-803",
        }] : []),
    ],
    schema_version: 2,
    ...overrides.projection,
  };
}

function createHarness({
  runtimeProfile,
  architectureCutoverGuard = async () => ({ allowed: true, bound_sessions: [] }),
  audit = null,
  callerOperatorBindings = {},
  clock = () => new Date("2026-08-08T11:20:00+08:00"),
  mutateRegistryResponse = null,
  enforceArchitectureLineage = false,
  projectionFailures = 0,
  readinessArtifact = null,
  readArchitectureSessionImpact = null,
  readTechnicalPlanSource = null,
  beforeArchitectureProjection = null,
  registerError = null,
  snapshotSequence = null,
  withReadinessClient = false,
  withReadinessResolver = true,
} = {}) {
  const registry = createRegistry({
    mutateResponse: mutateRegistryResponse,
    registerError,
    enforceArchitectureLineage,
  });
  const projections = [];
  const snapshotCalls = [];
  let currentReference = null;
  let failuresRemaining = projectionFailures;
  const openProjectClient = {
    async captureDeliveryArtScope({ deliveryRecordId, workItemRecordIds }) {
      snapshotCalls.push({ deliveryRecordId, workItemRecordIds });
      if (snapshotSequence?.length) {
        const next = snapshotSequence.shift();
        return typeof next === "string"
          ? {
              artDigest: next,
              projection: deliveryArtScopeProjection(
                deliveryRecordId,
                workItemRecordIds,
              ),
            }
          : next;
      }
      return {
        artDigest: workItemRecordIds.length === 1
          ? `sha256:${"e".repeat(64)}`
          : `sha256:${"a".repeat(64)}`,
        coveredRecordCount: workItemRecordIds.length,
        dependencyRecordCount: 0,
        relationCount: 0,
        projection: deliveryArtScopeProjection(
          deliveryRecordId,
          workItemRecordIds,
        ),
      };
    },
    async projectDeliveryArtReference(input) {
      const { beforeProjection, ...projection } = input;
      if (beforeProjection) {
        await beforeArchitectureProjection?.();
        await beforeProjection();
      }
      projections.push(structuredClone(projection));
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        const error = new Error("sensitive backend detail");
        error.errorClass = "update_conflict";
        throw error;
      }
      if (input.artifactType === "delivery_art_architecture_packet") {
        currentReference = {
          artifact_id: input.artifactId,
          artifact_status: input.artifactStatus,
          artifact_type: input.artifactType,
          custody_receipt: structuredClone(input.custodyReceipt),
          reference: structuredClone(input.artifact),
        };
      }
      return { projected: true, replayed: false };
    },
    async currentDeliveryArtReference() {
      if (!currentReference) {
        const error = new Error("current architecture is not configured by this harness");
        error.errorClass = "not_found";
        error.statusCode = 404;
        throw error;
      }
      return structuredClone(currentReference);
    },
  };
  const readiness = structuredClone(
    readinessArtifact ?? fixture("readiness-receipt.valid.json"),
  );
  const readinessIssues = [];
  const readinessClient = withReadinessClient
    ? {
        async issue({ finalizationCandidate, readinessRequest }) {
          readinessIssues.push({
            finalizationCandidate: structuredClone(finalizationCandidate),
            readinessRequest: structuredClone(readinessRequest),
          });
          return {
            artifact: structuredClone(readiness),
            receipt: {
              generation: 1,
              ref: sourceArtifactReference(readiness),
              resolution: "created",
              state: "durable",
            },
          };
        },
        async read({ reference }) {
          assert.deepEqual(reference, sourceArtifactReference(readiness));
          return {
            artifact: structuredClone(readiness),
            receipt: {
              generation: 1,
              ref: sourceArtifactReference(readiness),
              resolution: "read",
              state: "durable",
            },
          };
        },
      }
    : null;
  const service = createDeliveryArtArtifactService({
    runtimeProfile,
    architectureCutoverGuard,
    audit,
    callerOperatorBindings,
    clock,
    mutationAdmission: {
      admitted: true,
      reason: "test",
      writerTopology: "single-writer",
    },
    openProjectClient,
    readinessClient,
    readArchitectureSessionImpact,
    readTechnicalPlanSource,
    readinessReceiptResolver: withReadinessResolver
      ? async ({ reference }) => {
          assert.equal(reference.uri, readiness.custody.uri);
          assert.equal(reference.digest, readiness.integrity.content_digest);
          return structuredClone(readiness);
        }
      : null,
    registryClient: registry.client,
  });
  return {
    bindReadinessRequest(readinessRequest) {
      readiness.delivery_id = readinessRequest.delivery_id;
      readiness.covered_work_item_ids = [
        ...readinessRequest.covered_work_item_ids,
      ];
      readiness.subject = {
        artifact_id: readinessRequest.artifact_id,
        artifact_type: readinessRequest.artifact_type,
        digest: readinessRequest.digest,
        digest_kind: readinessRequest.digest_kind,
      };
      readiness.readiness.level = readinessRequest.readiness_level;
      readiness.integrity.content_digest = artifactContentDigest(readiness);
      readiness.custody.uri =
        `wgcf://receipts/art-readiness/${readiness.receipt_id.replaceAll(":", "-")}-${readiness.integrity.content_digest.slice("sha256:".length)}.json`;
    },
    projections,
    readiness,
    readinessIssues,
    registry,
    setCurrentReference(value) {
      currentReference = structuredClone(value);
    },
    service,
    snapshotCalls,
  };
}

test("reviewed session impact rejects a change that arrives during custody registration", async () => {
  let sourceRevision = "reviewed";
  let beforeProjection = () => {};
  let tick = 0;
  const harness = createHarness({
    clock: () => new Date(Date.UTC(2026, 7, 8, 2, 0, tick++)),
    readArchitectureSessionImpact: async () => ({ sessions: [], observation: sourceRevision }),
    beforeArchitectureProjection: () => beforeProjection(),
    enforceArchitectureLineage: true,
  });
  const author = status => harness.service.draftArchitecturePacket({
    callerId: CALLER_ID,
    includeSessionImpact: true,
    input: architectureV6DraftInput({ status }),
  });
  const draft = await author("draft");
  const approved = await author("architecture-ready");
  assert.equal(draft.architecture_packet.decision.status, "draft");
  assert.equal(approved.architecture_packet.decision.status, "architecture-ready");
  assert.equal(draft.session_impact.revision, approved.session_impact.revision);
  const record = candidate => harness.service.persistArchitecturePacket({
    artifact: candidate.architecture_packet,
    callerId: CALLER_ID,
    expectedImpactRevision: candidate.session_impact.revision,
  });

  beforeProjection = () => { sourceRevision = "a session changed during registration"; };
  await assert.rejects(() => record(approved), { code: "delivery_art_plan_impact_changed", statusCode: 409 });
  assert.equal(harness.projections.length, 0);
  const abandonedDigest = harness.registry.registrations[0].contentDigest;
  beforeProjection = () => {};
  const updated = await author("architecture-ready");
  assert.equal(updated.architecture_packet.custody.supersedes.digest, abandonedDigest);
  const saved = await record(updated);
  assert.deepEqual(saved.session_impact, updated.session_impact);
  assert.equal(harness.projections.length, 1);
  await assert.rejects(() => record(approved), { code: "delivery_art_plan_impact_changed", statusCode: 409 });
  assert.equal(harness.projections.length, 1);
});

test("a reviewed plan retries the exact registration after projection failure", async () => {
  const harness = createHarness({
    clock: () => new Date("2026-08-08T02:00:00.000Z"),
    enforceArchitectureLineage: true,
    projectionFailures: 1,
    readArchitectureSessionImpact: async () => ({ sessions: [], observation: "stable" }),
  });
  const approved = await harness.service.draftArchitecturePacket({
    callerId: CALLER_ID,
    includeSessionImpact: true,
    input: architectureV6DraftInput(),
  });
  const record = () => harness.service.persistArchitecturePacket({
    artifact: approved.architecture_packet,
    callerId: CALLER_ID,
    expectedImpactRevision: approved.session_impact.revision,
  });
  await assert.rejects(record, { code: "delivery_art_openproject_projection_failed", statusCode: 502 });
  const result = await record();
  assert.equal(result.owner_receipt.replayed, true);
  assert.equal(result.artifact.integrity.content_digest, approved.architecture_packet.integrity.content_digest);
  assert.equal(harness.registry.records.size, 1);
});

test("architecture authoring binds Console caller, operator authority, and fresh ART truth", async () => {
  const consoleCaller = "governance-operations-console";
  const auditEvents = [];
  const harness = createHarness({
    audit: { emit: (event) => auditEvents.push(structuredClone(event)) },
    callerOperatorBindings: { [consoleCaller]: CALLER_ID },
    clock: () => new Date("2026-08-08T10:00:00+08:00"),
  });

  const drafted = await harness.service.draftArchitecturePacket({
    callerId: consoleCaller,
    input: architectureV6DraftInput(),
    operatorId: CALLER_ID,
  });
  const packet = drafted.architecture_packet;

  assert.equal(packet.schema_version, 6);
  assert.equal(packet.artifact_id, "architecture-packet:delivery-698-v1");
  assert.equal(packet.operator.id, CALLER_ID);
  assert.equal(packet.decision.decided_by, CALLER_ID);
  assert.equal(packet.decision.decided_at, "2026-08-08T02:00:00.000Z");
  assert.equal(packet.source_snapshot.art_digest, `sha256:${"a".repeat(64)}`);
  assert.equal(packet.source_snapshot.art_ref, "openproject://work_packages/698");
  assert.equal(packet.custody.state, "local-draft");
  assert.equal(packet.custody.supersedes, null);
  assert.equal(
    packet.scope_fingerprint,
    architectureScopeFingerprint(packet),
  );
  assert.equal(packet.integrity.content_digest, artifactContentDigest(packet));
  assert.equal(harness.registry.registrations.length, 0);
  assert.deepEqual(
    auditEvents.map((event) => ({
      caller_id: event.caller.id,
      event_type: event.event_type,
      operator_id: event.operator.id,
      outcome: event.outcome,
      source: event.source,
      status: event.status,
    })),
    [{
      caller_id: consoleCaller,
      event_type: "delivery.artifact.candidate-authored",
      operator_id: CALLER_ID,
      outcome: "success",
      source: {
        record_ref: "openproject://work_packages/698",
        surface: consoleCaller,
      },
      status: "architecture-ready",
    }],
  );

  const persisted = await harness.service.persistArchitecturePacket({
    artifact: packet,
    callerId: consoleCaller,
    operatorId: CALLER_ID,
  });
  assert.equal(persisted.owner_receipt.caller_id, consoleCaller);
  assert.equal(persisted.owner_receipt.operator_id, CALLER_ID);
});

test("architecture authoring derives exact current supersession and draft authority state", async () => {
  const harness = createHarness({
    clock: () => new Date("2026-08-08T11:00:00+08:00"),
  });
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: architectureV6Candidate(),
    callerId: CALLER_ID,
  });
  const projection = harness.projections.at(-1);
  harness.setCurrentReference({
    artifact_id: persisted.artifact.artifact_id,
    artifact_status: "architecture-ready",
    artifact_type: "delivery_art_architecture_packet",
    custody_receipt: projection.custodyReceipt,
    reference: projection.artifact,
  });
  const input = architectureV6DraftInput();
  input.decision.status = "draft";

  const drafted = await harness.service.draftArchitecturePacket({
    callerId: CALLER_ID,
    input,
    operatorId: CALLER_ID,
  });

  assert.equal(
    drafted.architecture_packet.artifact_id,
    persisted.artifact.artifact_id,
  );
  assert.deepEqual(
    drafted.architecture_packet.custody.supersedes,
    sourceArtifactReference(persisted.artifact),
  );
  assert.equal(drafted.architecture_packet.decision.status, "draft");
  assert.equal(drafted.architecture_packet.decision.decided_by, null);
  assert.equal(drafted.architecture_packet.decision.decided_at, null);
});

test("architecture authoring rejects unbound callers and client authority fields", async () => {
  const input = architectureV6DraftInput();
  const auditEvents = [];
  const harness = createHarness({
    audit: { emit: (event) => auditEvents.push(structuredClone(event)) },
  });

  await assert.rejects(
    () => harness.service.draftArchitecturePacket({
      callerId: "governance-operations-console",
      input,
      operatorId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_caller_operator_binding_invalid",
  );

  await assert.rejects(
    () => harness.service.draftArchitecturePacket({
      callerId: CALLER_ID,
      input: { ...input, operator: { id: CALLER_ID } },
      operatorId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_authority_fields_forbidden" &&
      error.details.forbidden_fields.includes("operator"),
  );
  assert.equal(harness.snapshotCalls.length, 0);
  assert.deepEqual(
    auditEvents.map((event) => ({
      caller_id: event.caller.id,
      error_class: event.error_class,
      operator_id: event.operator.id,
      outcome: event.outcome,
      source: event.source,
      status: event.status,
    })),
    [
      {
        caller_id: "governance-operations-console",
        error_class: "delivery_art_caller_operator_binding_invalid",
        operator_id: CALLER_ID,
        outcome: "blocked",
        source: {
          record_ref: "openproject://work_packages/698",
          surface: "governance-operations-console",
        },
        status: "rejected",
      },
      {
        caller_id: CALLER_ID,
        error_class: "delivery_art_architecture_authority_fields_forbidden",
        operator_id: CALLER_ID,
        outcome: "blocked",
        source: {
          record_ref: "openproject://work_packages/698",
          surface: CALLER_ID,
        },
        status: "rejected",
      },
    ],
  );
});

test("architecture authoring rejects design topology that contradicts current ART", async () => {
  const input = architectureV6DraftInput();
  input.architecture.descendant_owner_map.find(
    (entry) => entry.work_item_id === "work-item-802",
  ).work_item_type = "User story";
  const harness = createHarness();

  await assert.rejects(
    () => harness.service.draftArchitecturePacket({
      callerId: CALLER_ID,
      input,
      operatorId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_scope_mismatch" &&
      error.details.material_errors.includes("work-item-802 type changed"),
  );
  assert.equal(harness.registry.registrations.length, 0);
});

test("architecture requires in-scope parents and permits roots with an out-of-scope parent", async () => {
  const input = architectureV6DraftInput();
  const { service, registry } = createHarness();
  const author = () => service.draftArchitecturePacket({
    callerId: CALLER_ID, input, operatorId: CALLER_ID,
  });
  const { architecture_packet: draft } = await author();
  const ownerMap = draft.architecture.descendant_owner_map;
  assert.equal(ownerMap.find(row => row.work_item_id === "work-item-801").parent_work_item_id, null);
  assert.equal(ownerMap.find(row => row.work_item_id === "work-item-802").parent_work_item_id, "work-item-801");

  input.architecture.descendant_owner_map.find(row => row.work_item_id === "work-item-802").parent_work_item_id = null;
  const mismatchedParent = error =>
    error.code === "delivery_art_architecture_scope_mismatch" &&
    error.details.material_errors.includes("work-item-802 parent changed");
  await assert.rejects(author, mismatchedParent);

  const candidate = architectureV6Candidate();
  candidate.architecture.descendant_owner_map.find(row => row.work_item_id === "work-item-802").parent_work_item_id = null;
  candidate.scope_fingerprint = architectureScopeFingerprint(candidate);
  candidate.integrity.content_digest = artifactContentDigest(candidate);
  await assert.rejects(
    () => service.persistArchitecturePacket({ artifact: candidate, callerId: CALLER_ID }),
    mismatchedParent,
  );
  assert.equal(registry.registrations.length, 0);
});

test("a single-repository plan validates and records with installation rules and no handoff", async () => {
  const input = architectureV6DraftInput();
  const work = "work-item-801";
  const repo = "workspace-governance";
  const unit = "delivery-698-source";
  input.covered_work_item_ids = [work];
  input.repo_revisions = input.repo_revisions.filter(pin => pin.repo === repo);
  input.architecture = {
    descendant_owner_map: [{ work_item_id: work, work_item_type: "Enabler", owner_repo: repo, parent_work_item_id: null }],
    work_item_execution_plan: [{ work_item_id: work, start_after_work_item_ids: [], close_after_work_item_ids: [], emits_human_gate_ids: [] }],
    landing_units: [{ id: unit, owner_repo: repo, source_backed: true, covered_work_item_ids: [work] }],
    source_landing_graph: { nodes: [unit], edges: [] },
    lifecycle_state_model: null,
    authorization_session_execution_model: null,
    evidence_receipt_handoffs: [],
    required_human_gates: [],
    runtime_activation_chains: [],
    contradictions_open_decisions: [],
    rollback_cleanup_terminal_conditions: {
      rollback_units: ["Restore the previous source revision."], cleanup_obligations: [],
      terminal_conditions: ["The change works and the reported failure is rejected."],
    },
  };
  const dimension = "Content validation";
  input.conformance_plan = {
    required: true,
    protocol_applicability: { applies: false, rationale: "No integration protocol changes." },
    dimensions: [dimension],
    work_item_dimension_applicability: [{ work_item_id: work, dimension_ids: [dimension] }],
    git_causality: { applies: false, rationale: "No Git dependency to prove.", claims: [] },
    cases: ["positive", "negative"].map(polarity => ({
      id: `case:${polarity}`, polarity, fidelity: "real-git", target_readiness: "merge-ready",
      applies_to_work_item_ids: [work], dimension_ids: [dimension], evidence_owner_landing_unit_id: unit,
      expected_outcome: polarity === "positive" ? "Accept the supported input." : "Reject the unsupported input.",
    })),
  };
  const { service, registry } = createHarness({ clock: () => new Date("2026-08-08T10:00:00+08:00") });
  const { architecture_packet: candidate } = await service.draftArchitecturePacket({
    callerId: CALLER_ID, input, operatorId: CALLER_ID,
  });
  assert.deepEqual(candidate.architecture.evidence_receipt_handoffs, []);
  assert.equal(candidate.architecture.runtime_boundaries.length, 2);
  assert.equal(candidate.architecture.authorization_session_execution_model, null);
  const { artifact } = await service.persistArchitecturePacket({ artifact: candidate, callerId: CALLER_ID });
  assert.equal(artifact.custody.state, "durable");
  assert.equal(registry.registrations.length, 1);
});

test("current architecture resolves the latest ART pointer through immutable custody", async () => {
  const harness = createHarness();
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: architectureV6Candidate(),
    callerId: CALLER_ID,
  });
  const projection = harness.projections.at(-1);
  harness.setCurrentReference({
    artifact_id: persisted.artifact.artifact_id,
    artifact_status: "architecture-ready",
    artifact_type: "delivery_art_architecture_packet",
    custody_receipt: projection.custodyReceipt,
    reference: projection.artifact,
  });

  const current = await harness.service.currentArchitecturePacket({
    deliveryId: persisted.artifact.delivery_id,
  });

  assert.equal(
    current.artifact.integrity.content_digest,
    persisted.artifact.integrity.content_digest,
  );
  assert.deepEqual(current.projected_reference.reference, projection.artifact);
});

test("current architecture preserves an immutable superseded packet under newer semantic validation", async () => {
  const harness = createHarness();
  const historicalCandidate = architectureV6Candidate();
  historicalCandidate.architecture.required_human_gates[0]
    .authority_work_item_id = "work-item-802";
  historicalCandidate.architecture.required_human_gates[0]
    .authority_owner_repo = "operator-orchestration-service";
  historicalCandidate.architecture.required_human_gates[0]
    .affected_landing_unit_ids = ["delivery-698-contract"];
  historicalCandidate.architecture.work_item_execution_plan[0]
    .emits_human_gate_ids = [];
  historicalCandidate.architecture.work_item_execution_plan[1]
    .emits_human_gate_ids = ["gate:security-source-merge"];
  historicalCandidate.scope_fingerprint = architectureScopeFingerprint(
    historicalCandidate,
  );
  historicalCandidate.integrity.content_digest = artifactContentDigest(
    historicalCandidate,
  );
  const historical = durableEnvelope(
    deliveryArtContentProjection(historicalCandidate),
    historicalCandidate.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(
    historical.artifact.integrity.content_digest,
    historical,
  );

  const successor = architectureV6Candidate();
  successor.custody.supersedes = sourceArtifactReference(historical.artifact);
  successor.scope_fingerprint = architectureScopeFingerprint(successor);
  successor.integrity.content_digest = artifactContentDigest(successor);
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: successor,
    callerId: CALLER_ID,
  });

  const current = await harness.service.currentArchitecturePacket({
    deliveryId: persisted.artifact.delivery_id,
  });
  assert.equal(
    current.artifact.integrity.content_digest,
    persisted.artifact.integrity.content_digest,
  );
});

test("architecture persistence rejects source-only supersession while preserving exact replay", async () => {
  const harness = createHarness();
  const original = architectureV6Candidate();
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: original,
    callerId: CALLER_ID,
  });
  const projection = harness.projections.at(-1);
  harness.setCurrentReference({
    artifact_id: persisted.artifact.artifact_id,
    artifact_status: "architecture-ready",
    artifact_type: "delivery_art_architecture_packet",
    custody_receipt: projection.custodyReceipt,
    reference: projection.artifact,
  });

  const replayed = await harness.service.persistArchitecturePacket({
    artifact: original,
    callerId: CALLER_ID,
  });
  assert.equal(replayed.owner_receipt.replayed, true);

  const sourceOnlyRefresh = architectureV6Candidate();
  sourceOnlyRefresh.source_snapshot.repo_revisions[0].commit = "f".repeat(40);
  sourceOnlyRefresh.custody.supersedes = sourceArtifactReference(
    persisted.artifact,
  );
  sourceOnlyRefresh.scope_fingerprint = architectureScopeFingerprint(
    sourceOnlyRefresh,
  );
  sourceOnlyRefresh.integrity.content_digest = artifactContentDigest(
    sourceOnlyRefresh,
  );

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: sourceOnlyRefresh,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_semantics_unchanged" &&
      error.details.current_reference.digest ===
        persisted.artifact.integrity.content_digest,
  );
});

test("architecture persistence rejects historical schema versions", async () => {
  const harness = createHarness();
  const historical = localCandidate(
    historicalProseArchitecture(),
    "historical-architecture",
  );

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: historical,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_upgrade_required" &&
      error.details.contract_posture === "historical-read-only" &&
      error.details.current_schema_version === 6,
  );
  assert.equal(harness.registry.registrations.length, 0);
});

test("architecture persistence rejects historical v4 after activation", async () => {
  const harness = createHarness();

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: architectureV4Candidate(),
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_upgrade_required" &&
      error.details.contract_posture === "historical-read-only" &&
      error.details.current_schema_version === 6,
  );
  assert.equal(harness.registry.registrations.length, 0);
});

test("current architecture lookup exposes a historical pointer as read-only", async () => {
  const harness = createHarness();
  const historical = historicalProseArchitecture();
  const persisted = durableEnvelope(
    deliveryArtContentProjection(historical),
    historical.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(historical.integrity.content_digest, persisted);
  harness.setCurrentReference({
    artifact_id: persisted.artifact.artifact_id,
    artifact_status: "architecture-ready",
    artifact_type: "delivery_art_architecture_packet",
    custody_receipt: sourceArtifactReference(persisted.custody_receipt),
    reference: sourceArtifactReference(persisted.artifact),
  });

  const current = await harness.service.currentArchitecturePacket({
    deliveryId: "delivery-698",
  });
  assert.equal(current.contract_posture, "historical-read-only");
  assert.equal(current.artifact.schema_version, historical.schema_version);
});

test("architecture v6 cutover requires exact supersession and an empty active-session inventory", async () => {
  const historical = historicalProseArchitecture();
  const persisted = durableEnvelope(
    deliveryArtContentProjection(historical),
    historical.integrity.content_digest,
    "created",
  );
  const currentReference = {
    artifact_id: persisted.artifact.artifact_id,
    artifact_status: "architecture-ready",
    artifact_type: "delivery_art_architecture_packet",
    custody_receipt: sourceArtifactReference(persisted.custody_receipt),
    reference: sourceArtifactReference(persisted.artifact),
  };
  const candidate = architectureV6Candidate();
  const blockedHarness = createHarness({
    readArchitectureSessionImpact: async () => ({ sessions: [], observation: "historical session retained" }),
    architectureCutoverGuard: async () => ({
      allowed: false,
      bound_sessions: [{ session_id: "work-session:delivery-698:active" }],
    }),
  });
  blockedHarness.registry.records.set(
    historical.integrity.content_digest,
    persisted,
  );
  blockedHarness.setCurrentReference(currentReference);

  await assert.rejects(
    () => blockedHarness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_supersession_required",
  );

  candidate.custody.supersedes = sourceArtifactReference(persisted.artifact);
  candidate.artifact_id = persisted.artifact.artifact_id;
  candidate.integrity.content_digest = artifactContentDigest(candidate);
  await assert.rejects(
    () => blockedHarness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_cutover_sessions_active" &&
      error.details.bound_sessions.length === 1,
  );
  assert.equal(blockedHarness.registry.registrations.length, 0);

  const storedV6 = durableEnvelope(
    deliveryArtContentProjection(candidate),
    candidate.integrity.content_digest,
    "created",
  );
  blockedHarness.registry.records.set(candidate.integrity.content_digest, storedV6);
  const reviewed = await blockedHarness.service.draftArchitecturePacket({
    callerId: CALLER_ID,
    includeSessionImpact: true,
    input: architectureV6DraftInput(),
  });
  assert.deepEqual(reviewed.architecture_packet.custody.supersedes, sourceArtifactReference(storedV6.artifact));
  await assert.rejects(() => blockedHarness.service.persistArchitecturePacket({
    artifact: reviewed.architecture_packet,
    expectedImpactRevision: reviewed.session_impact.revision,
    callerId: CALLER_ID,
  }), { code: "delivery_art_architecture_cutover_sessions_active", statusCode: 409 });
  assert.equal(blockedHarness.registry.registrations.length, 0);

  const admittedHarness = createHarness();
  admittedHarness.registry.records.set(
    historical.integrity.content_digest,
    persisted,
  );
  admittedHarness.setCurrentReference(currentReference);
  const admitted = await admittedHarness.service.persistArchitecturePacket({
    artifact: candidate,
    callerId: CALLER_ID,
  });
  assert.equal(admitted.artifact.schema_version, 6);
  assert.deepEqual(
    admitted.artifact.custody.supersedes,
    sourceArtifactReference(persisted.artifact),
  );
});

test("architecture admission rejects a declared dependency absent from live ART", async () => {
  const harness = createHarness({
    snapshotSequence: [{
      artDigest: `sha256:${"a".repeat(64)}`,
      projection: deliveryArtScopeProjection(698, [801, 802], {
        projection: { relations: [] },
      }),
    }],
  });

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: architectureV6Candidate(),
      callerId: CALLER_ID,
    }),
    (error) =>
      error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_scope_mismatch" &&
      error.details.material_errors.includes(
        "dependency or merge-order topology changed",
      ),
  );
  assert.equal(harness.registry.registrations.length, 0);
});

async function persistChain(
  harness,
  {
    finalize = true,
    issueOperatingReadiness = false,
    mutateFinalization = null,
  } = {},
) {
  const architectureInput = architectureV6Candidate();
  const architecture = await harness.service.persistArchitecturePacket({
    artifact: architectureInput,
    callerId: CALLER_ID,
  });

  const workStartInput = localCandidate(
    fixture("work-start-record.valid.json"),
    "work-start",
  );
  workStartInput.architecture.packet_ref = architecture.artifact.custody.uri;
  workStartInput.architecture.packet_digest = architecture.artifact.integrity.content_digest;
  workStartInput.architecture.readiness = "architecture-ready";
  workStartInput.readiness = {
    blockers: [],
    evaluated_at: null,
    level: "draft",
  };
  workStartInput.integrity.content_digest = artifactContentDigest(workStartInput);
  const workStart = await harness.service.evaluateWorkStart({
    artifact: workStartInput,
    callerId: CALLER_ID,
  });

  const reviewInput = localCandidate(
    fixture("review-packet-merge-ready.valid.json"),
    "review-packet",
  );
  reviewInput.status = "draft";
  reviewInput.readiness.level = "implementation-ready";
  reviewInput.work_start = {
    artifact_digest: workStart.artifact.integrity.content_digest,
    artifact_ref: workStart.artifact.custody.uri,
    scope_fingerprint: workStart.artifact.scope_fingerprint,
  };
  reviewInput.integrity.content_digest = artifactContentDigest(reviewInput);
  const mergeReady = await harness.service.markReviewPacketMergeReady({
    artifact: reviewInput,
    callerId: CALLER_ID,
  });

  const finalInput = localCandidate(
    fixture("review-packet-finalized.valid.json"),
    "review-packet-finalization",
    { supersedes: sourceArtifactReference(mergeReady.artifact) },
  );
  finalInput.status = "draft";
  finalInput.finalized_at = null;
  finalInput.readiness = {
    evaluated_at: mergeReady.artifact.readiness.evaluated_at,
    level: "implementation-ready",
    receipt_refs: [],
    subject_digest: null,
  };
  finalInput.work_start = structuredClone(mergeReady.artifact.work_start);
  mutateFinalization?.(finalInput);
  finalInput.integrity.content_digest = artifactContentDigest(finalInput);
  const prepared = await harness.service.prepareReviewPacketFinalization({
    artifact: finalInput,
    callerId: CALLER_ID,
  });
  harness.bindReadinessRequest(prepared.readiness_request);
  const operatingReadiness = issueOperatingReadiness
    ? await harness.service.issueReviewPacketOperatingReadiness({
        artifact: prepared.finalization_candidate,
        callerId: CALLER_ID,
      })
    : null;
  const finalized = finalize
    ? await harness.service.finalizeReviewPacket({
        artifact:
          operatingReadiness?.finalization_candidate ?? prepared.finalization_candidate,
        callerId: CALLER_ID,
        readinessReceiptRef:
          operatingReadiness?.readiness_receipt_ref ??
          sourceArtifactReference(harness.readiness),
      })
    : null;
  return {
    architecture,
    finalized,
    mergeReady,
    operatingReadiness,
    prepared,
    workStart,
  };
}

test("finalization rejects invalid generated completion payloads before custody", async () => {
  const harness = createHarness();

  await assert.rejects(
    () => persistChain(harness, {
      mutateFinalization(packet) {
        packet.evidence.changed_surfaces[0].summary = "src/unformatted-file.js";
      },
    }),
    (error) =>
      error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_completion_payload_preflight_failed" &&
      error.statusCode === 422 &&
      error.details.errors.some((issue) =>
        issue.includes("changed surface paths must be code-formatted")),
  );
  assert.equal(harness.registry.registrations.length, 3);
});

test("Delivery ART service preserves current merge evidence through the complete WGCF custody chain", async () => {
  const harness = createHarness();
  const chain = await persistChain(harness);

  assert.equal(chain.architecture.artifact.custody.backend, "wgcf-artifact-registry");
  assert.equal(chain.workStart.artifact.readiness.level, "implementation-ready");
  assert.equal(chain.mergeReady.artifact.status, "merge-ready");
  assert.equal(chain.finalized.artifact.status, "finalized");
  assert.equal(chain.finalized.artifact.readiness.level, "operating-ready");
  const finalizedCaseIds = new Set(
    ["tests", "validations", "runtime_and_live", "security_and_trust"]
      .flatMap((section) => chain.finalized.artifact.evidence[section] ?? [])
      .flatMap((entry) => entry.conformance_case_ids ?? []),
  );
  assert.deepEqual(
    [...finalizedCaseIds].sort(),
    ["case:contract-negative", "case:contract-positive"],
  );
  assert.deepEqual(
    chain.finalized.artifact.custody.supersedes,
    sourceArtifactReference(chain.mergeReady.artifact),
  );
  assert.equal(harness.registry.registrations.length, 4);
  assert.equal(harness.projections.length, 4);
  assert.equal(
    chain.prepared.readiness_request.digest,
    harness.readiness.subject.digest,
  );
  assert.equal(
    canonicalStringify(
      deliveryArtContentProjection(chain.finalized.artifact),
    ),
    canonicalStringify(
      harness.registry.registrations.at(-1).artifactContent,
    ),
  );
});

test("historical artifact resolution remains valid after the ART snapshot advances", async () => {
  const harness = createHarness();
  const historical = historicalProseArchitecture();
  const persisted = durableEnvelope(
    deliveryArtContentProjection(historical),
    historical.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(historical.integrity.content_digest, persisted);

  const resolved = await harness.service.resolveArtifact({
    reference: sourceArtifactReference(persisted.artifact),
  });

  assert.equal(
    resolved.artifact.integrity.content_digest,
    persisted.artifact.integrity.content_digest,
  );
  assert.equal(resolved.contract_posture, "historical-read-only");
  assert.equal(harness.snapshotCalls.length, 0);
});

test("lifecycle transitions accept ordinary progress after durable architecture approval", async () => {
  const originalDigest = `sha256:${"a".repeat(64)}`;
  const harness = createHarness({
    snapshotSequence: [
      originalDigest,
      originalDigest,
      `sha256:${"f".repeat(64)}`,
    ],
  });
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: architectureV6Candidate(),
    callerId: CALLER_ID,
  });

  const result = await harness.service.draftWorkStart({
    callerId: CALLER_ID,
    input: {
      architecture: {
        reference: sourceArtifactReference(persisted.artifact),
        required: true,
      },
      covered_work_item_ids: ["work-item-801"],
      delivery_id: "delivery-698",
      landing_unit: fixture("work-start-record.valid.json").landing_unit,
      operator: { decision_source: "operator" },
    },
  });

  assert.equal(result.work_start.architecture.readiness, "architecture-ready");
  assert.equal(harness.snapshotCalls.length, 4);
});

test("new work rejects a historical v2 architecture packet", async () => {
  const originalDigest = `sha256:${"a".repeat(64)}`;
  const harness = createHarness({
    snapshotSequence: [
      originalDigest,
      originalDigest,
      `sha256:${"f".repeat(64)}`,
    ],
  });
  const historical = architectureV2Candidate();
  const persisted = durableEnvelope(
    deliveryArtContentProjection(historical),
    historical.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(historical.integrity.content_digest, persisted);

  await assert.rejects(
    () => harness.service.draftWorkStart({
      callerId: CALLER_ID,
      input: {
        architecture: {
          reference: sourceArtifactReference(persisted.artifact),
          required: true,
        },
        covered_work_item_ids: ["work-item-801"],
        delivery_id: "delivery-698",
        landing_unit: fixture("work-start-record.valid.json").landing_unit,
        operator: { decision_source: "operator" },
      },
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_upgrade_required" &&
      error.details.contract_posture === "historical-read-only",
  );
});

test("new work rejects a historical v3 execution packet", async () => {
  const originalDigest = `sha256:${"a".repeat(64)}`;
  const harness = createHarness({
    snapshotSequence: [
      originalDigest,
      originalDigest,
      `sha256:${"f".repeat(64)}`,
    ],
  });
  const historical = architectureV3Candidate();
  const persisted = durableEnvelope(
    deliveryArtContentProjection(historical),
    historical.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(historical.integrity.content_digest, persisted);

  await assert.rejects(
    () => harness.service.draftWorkStart({
      callerId: CALLER_ID,
      input: {
        architecture: {
          reference: sourceArtifactReference(persisted.artifact),
          required: true,
        },
        covered_work_item_ids: ["work-item-801"],
        delivery_id: "delivery-698",
        landing_unit: fixture("work-start-record.valid.json").landing_unit,
        operator: { decision_source: "operator" },
      },
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_upgrade_required",
  );
});

test("new work rejects a valid v6 packet that is not the current ART reference", async () => {
  const harness = createHarness();
  await harness.service.persistArchitecturePacket({
    artifact: architectureV6Candidate(),
    callerId: CALLER_ID,
  });

  const staleCandidate = architectureV6Candidate();
  staleCandidate.decision.rationale =
    "A structurally valid but superseded architecture decision.";
  staleCandidate.scope_fingerprint = architectureScopeFingerprint(staleCandidate);
  staleCandidate.integrity.content_digest = artifactContentDigest(staleCandidate);
  const stale = durableEnvelope(
    deliveryArtContentProjection(staleCandidate),
    staleCandidate.integrity.content_digest,
    "created",
  );
  harness.registry.records.set(stale.artifact.integrity.content_digest, stale);

  await assert.rejects(
    () => harness.service.draftWorkStart({
      callerId: CALLER_ID,
      input: {
        architecture: {
          reference: sourceArtifactReference(stale.artifact),
          required: true,
        },
        covered_work_item_ids: ["work-item-801"],
        delivery_id: "delivery-698",
        landing_unit: fixture("work-start-record.valid.json").landing_unit,
        operator: { decision_source: "operator" },
      },
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_architecture_superseded",
  );
});

test("lifecycle transitions reject material structural drift in durable architecture", async () => {
  const originalDigest = `sha256:${"a".repeat(64)}`;
  const harness = createHarness({
    snapshotSequence: [
      originalDigest,
      originalDigest,
      {
        artDigest: `sha256:${"f".repeat(64)}`,
        projection: deliveryArtScopeProjection(698, [801, 802], {
          records: {
            802: {
              owner_repo: "security-architecture",
              parent_id: 698,
              type: "Task",
            },
          },
          projection: {
            covered_work_item_ids: ["work-item-801"],
            relations: [],
          },
        }),
      },
    ],
  });
  const persisted = await harness.service.persistArchitecturePacket({
    artifact: architectureV6Candidate(),
    callerId: CALLER_ID,
  });

  await assert.rejects(
    () => harness.service.draftWorkStart({
      callerId: CALLER_ID,
      input: {
        architecture: {
          reference: sourceArtifactReference(persisted.artifact),
          required: true,
        },
        covered_work_item_ids: ["work-item-801"],
        delivery_id: "delivery-698",
        landing_unit: fixture("work-start-record.valid.json").landing_unit,
        operator: { decision_source: "operator" },
      },
    }),
    (error) =>
      error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_snapshot_stale" &&
      error.details.freshness_class === "historical-material-semantics" &&
      error.details.material_errors.includes("covered work-item scope changed") &&
      error.details.material_errors.includes("work-item-802 owner changed") &&
      error.details.material_errors.includes("work-item-802 type changed") &&
      error.details.material_errors.includes("work-item-802 parent changed") &&
      error.details.material_errors.includes(
        "dependency or merge-order topology changed",
      ),
  );
  assert.equal(harness.snapshotCalls.length, 3);
});

test("Delivery ART service issues and resolves the exact WGCF operating-readiness receipt", async () => {
  const harness = createHarness({
    withReadinessClient: true,
    withReadinessResolver: false,
  });
  const chain = await persistChain(harness, { issueOperatingReadiness: true });

  assert.equal(harness.readinessIssues.length, 1);
  assert.deepEqual(
    harness.readinessIssues[0].readinessRequest,
    chain.prepared.readiness_request,
  );
  assert.equal(
    harness.readinessIssues[0].finalizationCandidate.integrity.content_digest,
    chain.prepared.finalization_candidate.integrity.content_digest,
  );
  assert.deepEqual(
    chain.operatingReadiness.readiness_receipt_ref,
    sourceArtifactReference(harness.readiness),
  );
  assert.equal(chain.finalized.artifact.status, "finalized");
});

test("Delivery ART service authors lifecycle candidates without claiming durable custody", async () => {
  const harness = createHarness();
  const workStartFixture = fixture("work-start-record.valid.json");
  const reviewFixture = fixture("review-packet-merge-ready.valid.json");
  const finalizedFixture = fixture("review-packet-finalized.valid.json");

  const workStartDraft = await harness.service.draftWorkStart({
    callerId: CALLER_ID,
    input: {
      architecture: { reference: null, required: false },
      covered_work_item_ids: ["work-item-801"],
      delivery_id: "delivery-698",
      landing_unit: workStartFixture.landing_unit,
      operator: { decision_source: "operator" },
    },
  });
  assert.equal(workStartDraft.work_start.custody.state, "local-draft");
  assert.equal(workStartDraft.work_start.readiness.level, "draft");
  assert.equal(harness.registry.registrations.length, 0);
  assert.equal(harness.projections.length, 0);

  const chain = await persistChain(harness, { finalize: false });
  const registrationCount = harness.registry.registrations.length;
  const projectionCount = harness.projections.length;
  const reviewDraft = await harness.service.draftReviewPacket({
    callerId: CALLER_ID,
    input: {
      evidence: reviewFixture.evidence,
      exceptions: [],
      landing_unit: reviewFixture.landing_unit,
      operator: { decision_source: "operator" },
      work_start_ref: sourceArtifactReference(chain.workStart.artifact),
    },
  });
  assert.equal(reviewDraft.review_packet.schema_version, 2);
  assert.equal(reviewDraft.review_packet.status, "draft");
  assert.equal(reviewDraft.review_packet.custody.state, "local-draft");

  const postMergeEvidence = structuredClone(finalizedFixture.evidence);
  const postMergeValidation = {
    ...structuredClone(postMergeEvidence.validations[0]),
    id: "evidence:post-merge-validation",
    name: "Post-merge validation",
    summary: "The merged source head passed its post-merge validation.",
  };
  postMergeEvidence.runtime_and_live.push(postMergeValidation);
  postMergeEvidence.acceptance_mapping[0].evidence_ids.push(
    postMergeValidation.id,
  );
  const finalizationDraft = await harness.service.draftReviewPacketFinalization({
    callerId: CALLER_ID,
    input: {
      evidence: postMergeEvidence,
      exceptions: finalizedFixture.exceptions,
      merge_ready_ref: sourceArtifactReference(chain.mergeReady.artifact),
      merged_repos: finalizedFixture.landing_unit.repos,
    },
  });
  assert.equal(finalizationDraft.finalization_candidate.status, "draft");
  assert.deepEqual(
    finalizationDraft.finalization_candidate.custody.supersedes,
    sourceArtifactReference(chain.mergeReady.artifact),
  );
  assert.ok(
    finalizationDraft.finalization_candidate.evidence.runtime_and_live.some(
      (entry) => entry.id === postMergeValidation.id,
    ),
  );
  assert.equal(harness.registry.registrations.length, registrationCount);
  assert.equal(harness.projections.length, projectionCount);
});

test("Delivery ART service projects Review Packet requirements from durable work-start truth", async () => {
  const harness = createHarness();
  const chain = await persistChain(harness, { finalize: false });
  const plan = chain.workStart.artifact.landing_unit.branch_plan[0];
  const input = {
    current_document: null,
    source: {
      base_commit: plan.base_commit,
      base_ref: plan.base_ref,
      branch: plan.branch,
      changed_files: ["src/delivery-art/review-evidence.js"],
      head_commit: "9".repeat(40),
      repo_name: plan.repo,
    },
    work_start_ref: sourceArtifactReference(chain.workStart.artifact),
  };

  const projected = await harness.service.projectReviewEvidence({
    callerId: CALLER_ID,
    input,
  });

  assert.equal(projected.evidence_document.evidence.changed_surfaces.length, 1);
  assert.equal(
    projected.evidence_document.evidence.acceptance_mapping[0].work_item_id,
    "work-item-801",
  );
  assert.equal(projected.readiness.ready, false);
  assert.equal(
    projected.readiness.findings.some((entry) =>
      entry.code === "conformance_case_evidence_missing"),
    true,
  );
  assert.equal(harness.snapshotCalls.length >= 3, true);

  await assert.rejects(
    () => harness.service.projectReviewEvidence({
      callerId: "operator:another-owner",
      input,
    }),
    (error) =>
      error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_operator_mismatch",
  );
});

test("post-merge authoring cannot replace merge-ready evidence", async () => {
  const harness = createHarness();
  const chain = await persistChain(harness, { finalize: false });
  const finalizedFixture = fixture("review-packet-finalized.valid.json");
  const replacementEvidence = structuredClone(finalizedFixture.evidence);
  const originalTestId = replacementEvidence.tests[0].id;
  replacementEvidence.tests[0].id = "evidence:replacement-test";
  replacementEvidence.acceptance_mapping[0].evidence_ids =
    replacementEvidence.acceptance_mapping[0].evidence_ids.map((evidenceId) =>
      evidenceId === originalTestId ? replacementEvidence.tests[0].id : evidenceId);

  await assert.rejects(
    () => harness.service.draftReviewPacketFinalization({
      callerId: CALLER_ID,
      input: {
        evidence: replacementEvidence,
        exceptions: finalizedFixture.exceptions,
        merge_ready_ref: sourceArtifactReference(chain.mergeReady.artifact),
        merged_repos: finalizedFixture.landing_unit.repos,
      },
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_artifact_invalid" &&
      error.details.errors.some((entry) =>
        entry.includes(`did not preserve merge-ready evidence ${originalTestId}`)),
  );
});

test("Delivery ART service preserves a blocked readiness receipt but refuses finalization", async () => {
  const blockedReceipt = fixture("readiness-receipt.valid.json");
  blockedReceipt.findings = [
    {
      authority_ref: "https://example.test/delivery-art-authority",
      id: "required-evidence-failed",
      severity: "blocker",
      summary: "A required evidence result failed.",
    },
  ];
  blockedReceipt.readiness.mutation_allowed = false;
  blockedReceipt.readiness.outcome = "blocked";
  blockedReceipt.integrity.content_digest = artifactContentDigest(blockedReceipt);
  blockedReceipt.custody.uri = [
    "wgcf://receipts/art-readiness/art-readiness-receipt-",
    blockedReceipt.receipt_id.split(":")[1],
    "-",
    blockedReceipt.integrity.content_digest.slice("sha256:".length),
    ".json",
  ].join("");
  const harness = createHarness({
    readinessArtifact: blockedReceipt,
    withReadinessClient: true,
    withReadinessResolver: false,
  });
  const chain = await persistChain(harness, {
    finalize: false,
    issueOperatingReadiness: true,
  });

  assert.equal(
    chain.operatingReadiness.readiness_receipt.readiness.outcome,
    "blocked",
  );
  const registrationCount = harness.registry.registrations.length;
  await assert.rejects(
    () => harness.service.finalizeReviewPacket({
      artifact: chain.operatingReadiness.finalization_candidate,
      callerId: CALLER_ID,
      readinessReceiptRef: chain.operatingReadiness.readiness_receipt_ref,
    }),
    (error) =>
      error instanceof DeliveryArtServiceError &&
      error.statusCode === 409 &&
      error.code === "delivery_art_operating_readiness_not_ready",
  );
  assert.equal(harness.registry.registrations.length, registrationCount);
});

test("registry failure prevents any OpenProject projection", async () => {
  const harness = createHarness({
    registerError: new DeliveryArtServiceError(
      "test_registry_unavailable",
      "registry unavailable",
      503,
    ),
  });
  const candidate = architectureV6Candidate();

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error.code === "test_registry_unavailable",
  );
  assert.equal(harness.projections.length, 0);
});

test("service rejects its transformed candidate before registry custody", async () => {
  const harness = createHarness();
  const candidate = localCandidate(
    fixture("work-start-record.valid.json"),
    "invalid-transformed-work-start",
  );
  candidate.architecture = {
    packet_digest: null,
    packet_ref: null,
    readiness: "not-required",
    required: false,
  };
  candidate.source_snapshot.captured_at = "2026-08-08T10:11:00+08:00";
  candidate.readiness = {
    blockers: [],
    evaluated_at: null,
    level: "draft",
  };
  candidate.scope_fingerprint = workStartScopeFingerprint(candidate);
  candidate.integrity.content_digest = artifactContentDigest(candidate);

  await assert.rejects(
    () => harness.service.evaluateWorkStart({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_candidate_invalid" &&
      error.details.errors.some((entry) =>
        entry.includes("source_snapshot.captured_at must be no later than readiness.evaluated_at")),
  );
  assert.equal(harness.registry.registrations.length, 0);
  assert.equal(harness.projections.length, 0);
});

test("projection failure preserves durable refs and retry reuses the same digest", async () => {
  const harness = createHarness({ projectionFailures: 1 });
  const candidate = architectureV6Candidate();
  let firstError;
  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => {
      firstError = error;
      return error instanceof DeliveryArtServiceError &&
        error.code === "delivery_art_openproject_projection_failed";
    },
  );
  assert.match(firstError.details.artifact_ref.uri, /^wgcf:\/\/artifacts\/delivery-art/);
  assert.equal(firstError.details.projection_error, "update_conflict");
  assert.doesNotMatch(JSON.stringify(firstError), /sensitive backend detail/);

  const retried = await harness.service.persistArchitecturePacket({
    artifact: candidate,
    callerId: CALLER_ID,
  });
  assert.equal(retried.owner_receipt.replayed, true);
  assert.equal(harness.registry.registrations.length, 2);
  assert.equal(
    harness.registry.registrations[0].contentDigest,
    harness.registry.registrations[1].contentDigest,
  );
});

test("snapshot drift after registry custody fails before projection without deletion", async () => {
  const harness = createHarness({
    snapshotSequence: [
      `sha256:${"a".repeat(64)}`,
      `sha256:${"b".repeat(64)}`,
    ],
  });
  const candidate = architectureV6Candidate();

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_snapshot_stale",
  );
  assert.equal(harness.registry.registrations.length, 1);
  assert.equal(harness.registry.records.size, 1);
  assert.equal(harness.projections.length, 0);
});

test("caller mismatch is rejected before custody or projection", async () => {
  const harness = createHarness();
  const candidate = architectureV6Candidate();

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: "operator:someone-else",
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_operator_mismatch" &&
      error.statusCode === 403,
  );
  assert.equal(harness.registry.registrations.length, 0);
  assert.equal(harness.projections.length, 0);
});

test("service rejects a registry response whose durable body differs from submitted content", async () => {
  const harness = createHarness({
    mutateRegistryResponse(response) {
      response.artifact.decision.rationale = "WGCF returned different content.";
      return response;
    },
  });
  const candidate = architectureV6Candidate();

  await assert.rejects(
    () => harness.service.persistArchitecturePacket({
      artifact: candidate,
      callerId: CALLER_ID,
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_registry_content_mismatch",
  );
  assert.equal(harness.projections.length, 0);
});

test("finalization fails closed when no trusted readiness receipt resolver exists", async () => {
  const harness = createHarness({ withReadinessResolver: false });
  const architecture = durableEnvelope(
    deliveryArtContentProjection(fixture("architecture-packet.valid.json")),
    fixture("architecture-packet.valid.json").integrity.content_digest,
    "created",
  );
  const workStart = durableEnvelope(
    deliveryArtContentProjection(fixture("work-start-record.valid.json")),
    fixture("work-start-record.valid.json").integrity.content_digest,
    "created",
  );
  const mergeReady = durableEnvelope(
    deliveryArtContentProjection(fixture("review-packet-merge-ready.valid.json")),
    fixture("review-packet-merge-ready.valid.json").integrity.content_digest,
    "created",
  );
  for (const envelope of [architecture, workStart, mergeReady]) {
    harness.registry.records.set(envelope.artifact.integrity.content_digest, envelope);
  }

  const candidate = localCandidate(
    fixture("review-packet-finalized.valid.json"),
    "review-packet-finalization",
    { supersedes: sourceArtifactReference(mergeReady.artifact) },
  );
  candidate.status = "draft";
  candidate.finalized_at = null;
  candidate.readiness = {
    evaluated_at: mergeReady.artifact.readiness.evaluated_at,
    level: "implementation-ready",
    receipt_refs: [],
    subject_digest: null,
  };
  candidate.integrity.content_digest = artifactContentDigest(candidate);

  await assert.rejects(
    () => harness.service.finalizeReviewPacket({
      artifact: candidate,
      callerId: CALLER_ID,
      readinessReceiptRef: sourceArtifactReference(harness.readiness),
    }),
    (error) => error instanceof DeliveryArtServiceError &&
      error.code === "delivery_art_readiness_resolver_unavailable" &&
      error.statusCode === 503,
  );
  assert.equal(harness.registry.registrations.length, 0);
  assert.equal(harness.projections.length, 0);
});

test("Technical Plan fact reads bind the caller and respect covered ownership and existing pins", async () => {
  const calls = [];
  const { service, projections } = createHarness({
    callerOperatorBindings: { console: "operator" },
    readTechnicalPlanSource: async (input, context) => {
      calls.push({ input, context });
      if (input.ownerRepo === "platform-engineering") throw Error("private connection details");
      return { repo: input.ownerRepo, base_ref: "origin/main", commit: "b".repeat(40) };
    },
  });
  const input = { kind: "revision", delivery_id: "delivery-698",
    covered_work_item_ids: ["work-item-801", "work-item-802", "work-item-803"],
    preserve_repositories: ["workspace-governance"] };
  const options = { callerId: "console", operatorId: "operator", input };
  await assert.rejects(service.technicalPlanFacts({ ...options, operatorId: "other" }), { statusCode: 403 });
  await assert.rejects(service.technicalPlanFacts({ ...options, input: { ...input, repo: "unrelated" } }), { statusCode: 422 });
  assert.equal(calls.length, 0);
  assert.deepEqual(await service.technicalPlanFacts(options), {
    delivery_id: input.delivery_id, kind: input.kind, facts: [
      { repo: "operator-orchestration-service", status: "available", fact: {
        repo: "operator-orchestration-service", base_ref: "origin/main", commit: "b".repeat(40),
      } },
      { repo: "platform-engineering", status: "unavailable" },
      { repo: "workspace-governance", status: "pinned" },
    ],
  });
  assert.deepEqual(calls.map(call => call.context), [
    { caller_id: "console", operator_id: "operator", work_item_id: "work-item-802" },
    { caller_id: "console", operator_id: "operator", work_item_id: "work-item-803" },
  ]);
  assert.deepEqual(await service.technicalPlanFacts({ ...options, input: { ...input, kind: "recorded-authorization" } }),
    { delivery_id: input.delivery_id, kind: "recorded-authorization", refs: [] });
  assert.deepEqual(projections, []);
});

test("Technical Plan reuses references from the accepted plan for the same initiative", async () => {
  const { service } = createHarness();
  const artifact = architectureV6Candidate();
  const authority = { uri: "https://github.com/example/owner/blob/commit/authorization.md", digest: "sha256:" + "d".repeat(64) };
  artifact.architecture.authorization_session_execution_model.authority_refs = [authority];
  artifact.integrity.content_digest = artifactContentDigest(artifact);
  await service.persistArchitecturePacket({ artifact, callerId: CALLER_ID });
  const input = { kind: "recorded-authorization", delivery_id: artifact.delivery_id,
    covered_work_item_ids: artifact.covered_work_item_ids };
  assert.deepEqual(await service.technicalPlanFacts({ input, callerId: CALLER_ID }),
    { delivery_id: artifact.delivery_id, kind: "recorded-authorization", refs: [authority] });
  await assert.rejects(service.technicalPlanFacts({ input: { ...input, delivery_id: "delivery-1" }, callerId: CALLER_ID }), { statusCode: 502 });
});

test("only a verified original v3 plan can explain archived development detail", async () => {
  function planEnvelope(change = () => {}) {
    const plan = architectureV3Candidate();
    const [{ producer, consumer, artifact, acceptance }] = plan.architecture.evidence_receipt_handoffs;
    plan.architecture.evidence_receipt_handoffs = [{ producer, consumer, artifact, acceptance }];
    change(plan);
    plan.scope_fingerprint = architectureScopeFingerprint(plan);
    return durableEnvelope(plan, artifactContentDigest(plan), "read");
  }
  function readers(envelope, runtimeProfile = "dev-integration") {
    const { service, registry } = createHarness({ runtimeProfile });
    const reference = sourceArtifactReference(envelope.artifact);
    registry.records.set(reference.digest, envelope);
    return {
      current: () => service.resolveArtifact({ reference }),
      history: () => service.resolveClosedReviewArtifact({ reference }),
    };
  }
  const invalid = { code: "delivery_art_dependency_invalid" };
  const original = planEnvelope();
  const development = readers(original);
  await assert.rejects(development.current(), invalid);
  assert.deepEqual(await development.history(), { archivedPlan: original.artifact.custody.uri });
  const production = readers(original, "prod");
  await assert.rejects(production.current(), invalid);
  await assert.rejects(production.history(), invalid);
  for (const change of [
    plan => { plan.architecture.evidence_receipt_handoffs[0].handoff_id = "handoff:partial"; },
    plan => { delete plan.architecture.evidence_receipt_handoffs[0].acceptance; },
    plan => { plan.schema_version = 6; },
    plan => { plan.architecture.work_item_execution_plan[0].start_after_work_item_ids = ["work-item-801"]; },
  ]) {
    const changed = readers(planEnvelope(change));
    await assert.rejects(changed.current(), invalid);
    await assert.rejects(changed.history(), invalid);
  }
  for (const change of [
    response => { response.artifact.custody.persisted_at = "2026-09-30T09:10:07Z"; },
    response => { response.artifact.architecture.evidence_receipt_handoffs[0].consumer = "different"; },
    response => { response.custody_receipt.subject.artifact_id = "architecture-packet:delivery-999"; },
  ]) {
    const envelope = planEnvelope();
    change(envelope);
    const changed = readers(envelope);
    await assert.rejects(changed.current(), invalid);
    await assert.rejects(changed.history(), invalid);
  }
  const missing = planEnvelope();
  delete missing.custody_receipt;
  const unbound = readers(missing);
  const missingReceipt = { code: "delivery_art_dependency_binding_invalid" };
  await assert.rejects(unbound.current(), missingReceipt);
  await assert.rejects(unbound.history(), missingReceipt);
});

test("archived sessions require a matching review and never certify partial evidence", async () => {
  const deliveryId = "delivery-698", workItemId = "work-item-801";
  const ref = "openproject://work_packages/801";
  const [planUri, reviewUri, currentUri, offlineUri] = [..."abcd"].map(letter =>
    "wgcf://artifacts/delivery-art/sha256/" + letter.repeat(64));
  const archivedReview = { planUri, deliveryId, workItemIds: [workItemId],
    operatorId: "operator:test", persistedAt: "2026-09-11T10:00:00Z" };
  const receipt = { delivery_id: deliveryId, closed_by: archivedReview.operatorId, outcome: "complete",
    finalized_at: "2026-09-11T10:01:00Z", protected_evidence_refs: [ref, planUri, reviewUri] };
  const resolveArtifact = async ({ reference }) => {
    if (reference.uri === planUri) return { archivedPlan: planUri };
    if (reference.uri === reviewUri) return { archivedReview };
    if (reference.uri === currentUri) return { artifact: {
      artifact_type: "art_review_packet", status: "finalized", delivery_id: deliveryId,
      custody: { state: "durable" }, operator: { id: receipt.closed_by }, covered_work_item_ids: [workItemId],
      readiness: { level: "operating-ready" }, evidence: { tests: [{ name: "checks", result: "pass" }] },
    } };
    throw new Error("access denied");
  };
  const read = (...receipts) => readClosedWorkReviews({ receipts, deliveryId, workItemId, resolveArtifact });
  assert.deepEqual(await read(receipt), { review: null, unavailable: false, archivedCount: 1 });
  for (const patch of [
    { closed_by: "someone-else" }, { outcome: "failed" }, { finalized_at: "2026-10-01T00:00:00Z" },
    { protected_evidence_refs: [ref, planUri] }, { protected_evidence_refs: [ref, reviewUri, offlineUri] },
  ]) assert.deepEqual(await read({ ...receipt, ...patch }), { review: null, unavailable: true });
  const current = { ...receipt, protected_evidence_refs: [ref, currentUri] };
  const unavailable = { ...receipt, protected_evidence_refs: [ref, offlineUri] };
  const partial = await read(receipt, current);
  assert.equal(partial.unavailable, false);
  assert.equal(partial.archivedCount, 1);
  assert.equal(partial.review.verification_recorded, false);
  assert.deepEqual(partial.review.passed_checks, []);
  assert.equal((await read(receipt, current, unavailable)).unavailable, true);
  const links = await readCompletedChildReviewLinks({ deliveryId, resolveArtifact,
    context: { target_item: { id: 800 }, previously_completed_related_items: [
      { relation: "completed_child", item: { id: 801, parent_id: 800, status: "done", record_ref: ref } },
    ] }, store: { readCleanupReceiptsByAlias: () => [receipt] },
    listReferences: () => assert.fail("no retry for known archives"),
  });
  assert.deepEqual(links, { completed_child_count: 1, archived_child_count: 1, matched_child_count: 0,
    unavailable_child_count: 0, links: [] });
});
