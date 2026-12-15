import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  canonicalDigest,
  canonicalJsonErrors,
  canonicalStringify,
} from "./canonical-json.js";

const CONTRACT_DIR = fileURLToPath(
  new URL("../../contracts/delivery-art/", import.meta.url),
);
const MANIFEST = JSON.parse(
  readFileSync(path.join(CONTRACT_DIR, "manifest.json"), "utf8"),
);
const REQUIRED_INVALIDATION_INPUTS = [
  "art-descendant-or-dependency-change",
  "owner-or-rollback-boundary-change",
  "base-ref-or-commit-change",
  "architecture-decision-or-digest-change",
  "validation-or-security-obligation-change",
];
const EVIDENCE_SECTIONS = [
  "changed_surfaces",
  "tests",
  "validations",
  "runtime_and_live",
  "security_and_trust",
];
const SOURCE_BACKED_DECISIONS = new Set([
  "feature_single_landing_unit",
  "child_isolated_landing_unit",
]);
const PROTOCOL_CONFORMANCE_DIMENSIONS = new Set([
  "command-and-acknowledgement-semantics",
  "deterministic-identities-and-idempotency",
  "state-mutation-ordering",
  "retry-cancel-replay-and-recovery-semantics",
  "bounded-failure-mapping",
  "authorization-integrity-and-replay-resistance",
  "session-scenario-and-execution-binding",
  "result-and-owner-receipt-completeness",
  "immutable-baseline-and-restore-evidence",
  "lifecycle-state-matrix",
  "cross-artifact-timeline-ordering",
  "shared-validator-compatibility",
]);
const READINESS_RANK = new Map([
  ["merge-ready", 1],
  ["operating-ready", 2],
]);
export const DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION = 6;
const durableCustodyOwner = "workspace-governance-control-fabric";
const orchestrationOwner = "operator-orchestration-service";
const persistCapability = "delivery-art.persist-canonical-artifacts";
const projectContentCapability = "delivery-art.project-canonical-content-to-openproject";

export const installationArchitectureRuntimeBoundaries = [
  {
    owner_repo: orchestrationOwner,
    allowed_capability_ids: [
      "delivery-art.author-canonical-artifacts",
      "delivery-art.submit-canonical-artifacts-to-wgcf",
      "delivery-art.project-safe-references-to-openproject",
    ],
    prohibited_capability_ids: [persistCapability, projectContentCapability],
  },
  {
    owner_repo: durableCustodyOwner,
    allowed_capability_ids: [persistCapability],
    prohibited_capability_ids: [projectContentCapability],
  },
];

export const DELIVERY_ART_ARCHITECTURE_HISTORICAL_SCHEMA_VERSIONS = Object.freeze([
  1,
  2,
  3,
  4,
  5,
]);

export function deliveryArtArchitectureContractPosture(artifact) {
  if (artifact?.artifact_type !== "delivery_art_architecture_packet") {
    return null;
  }
  if (artifact.schema_version === DELIVERY_ART_ARCHITECTURE_CURRENT_SCHEMA_VERSION) {
    return "current";
  }
  if (DELIVERY_ART_ARCHITECTURE_HISTORICAL_SCHEMA_VERSIONS.includes(
    artifact.schema_version,
  )) {
    return "historical-read-only";
  }
  return "unsupported";
}

function reviewPacketEvidenceTargetReadiness(artifact) {
  if (artifact.status !== "draft") {
    return artifact.readiness?.level;
  }
  return artifact.custody?.supersedes
    ? "operating-ready"
    : "merge-ready";
}

function loadValidators() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validators = new Map();
  let reviewPacketEvidenceValidator = null;

  for (const [artifactType, entry] of Object.entries(MANIFEST.schemas)) {
    const schemaPath = path.join(CONTRACT_DIR, entry.path);
    const raw = readFileSync(schemaPath);
    const actualDigest = createHash("sha256").update(raw).digest("hex");
    if (actualDigest !== entry.sha256) {
      throw new Error(
        `Delivery ART schema snapshot ${entry.path} does not match its authority manifest.`,
      );
    }
    const schema = JSON.parse(raw.toString("utf8"));
    validators.set(artifactType, ajv.compile(schema));
    if (artifactType === "art_review_packet") {
      reviewPacketEvidenceValidator = ajv.compile({
        ...schema.properties.evidence,
        $defs: schema.$defs,
      });
    }
  }
  return { reviewPacketEvidenceValidator, validators };
}

const {
  reviewPacketEvidenceValidator: REVIEW_PACKET_EVIDENCE_VALIDATOR,
  validators: VALIDATORS,
} = loadValidators();

function clone(value) {
  return structuredClone(value);
}

function normalizedStringSet(values) {
  return new Set(Array.isArray(values) ? values.filter((entry) => typeof entry === "string") : []);
}

function sameStringSet(left, right) {
  const leftSet = normalizedStringSet(left);
  const rightSet = normalizedStringSet(right);
  return leftSet.size === rightSet.size && [...leftSet].every((entry) => rightSet.has(entry));
}

function stringValues(values) {
  return Array.isArray(values)
    ? values.filter((entry) => typeof entry === "string")
    : [];
}

function objectValues(values) {
  return Array.isArray(values)
    ? values.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
    : [];
}

function duplicateValues(values) {
  const seen = new Set();
  return values.filter((value) => {
    if (seen.has(value)) {
      return true;
    }
    seen.add(value);
    return false;
  });
}

function setDifference(left, right) {
  return new Set([...left].filter((entry) => !right.has(entry)));
}

function setIntersection(left, right) {
  return new Set([...left].filter((entry) => right.has(entry)));
}

function graphIsAcyclic(nodes, edges) {
  const adjacency = new Map([...nodes].map((node) => [node, []]));
  const indegree = new Map([...nodes].map((node) => [node, 0]));
  for (const [before, after] of edges) {
    adjacency.get(before)?.push(after);
    indegree.set(after, (indegree.get(after) ?? 0) + 1);
  }
  const ready = [...nodes].filter((node) => indegree.get(node) === 0);
  let visited = 0;
  while (ready.length > 0) {
    const node = ready.pop();
    visited += 1;
    for (const next of adjacency.get(node) ?? []) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) {
        ready.push(next);
      }
    }
  }
  return visited === nodes.size;
}

function graphHasPath(edges, start, target) {
  const adjacency = new Map();
  for (const [before, after] of edges) {
    const dependents = adjacency.get(before) ?? [];
    dependents.push(after);
    adjacency.set(before, dependents);
  }
  const pending = [...(adjacency.get(start) ?? [])];
  const visited = new Set();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === target) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(adjacency.get(current) ?? []));
  }
  return false;
}

function sameCanonicalValue(left, right) {
  return canonicalStringify(left) === canonicalStringify(right);
}

function timestamp(value) {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function requireTimeOrder(errors, earlierName, earlierValue, laterName, laterValue, { strict = false } = {}) {
  const earlier = timestamp(earlierValue);
  const later = timestamp(laterValue);
  if (earlier === null || later === null) {
    return;
  }
  if ((strict && earlier >= later) || (!strict && earlier > later)) {
    errors.push(
      `${earlierName} must be ${strict ? "earlier than" : "no later than"} ${laterName}`,
    );
  }
}

function entityNumber(value, prefix) {
  const match = typeof value === "string"
    ? value.match(new RegExp(`^${prefix}-([1-9][0-9]*)$`))
    : null;
  return match?.[1] ?? null;
}

function openProjectWorkPackageNumber(value) {
  return typeof value === "string"
    ? value.match(/^openproject:\/\/work_packages\/([1-9][0-9]*)$/)?.[1] ?? null
    : null;
}

function identifierScopedTo(value, prefix, deliveryId) {
  return typeof value === "string" && typeof deliveryId === "string" &&
    new RegExp(`^${prefix}:${deliveryId}(?:$|[-:.])`).test(value);
}

function referenceDigestErrors(reference, digest, label) {
  if (typeof reference !== "string" || typeof digest !== "string") {
    return [];
  }
  return reference.includes(digest.replace(/^sha256:/, ""))
    ? []
    : [`${label} must include its declared content digest`];
}

function evidenceResults(packet) {
  const evidence = packet.evidence ?? {};
  return ["tests", "validations", "runtime_and_live", "security_and_trust"]
    .flatMap((section) => objectValues(evidence[section]));
}

export function deliveryArtContentProjection(artifact) {
  const projection = clone(artifact);
  const custody = projection.custody;
  delete projection.custody;
  if (custody?.supersedes && typeof custody.supersedes === "object") {
    projection.custody = {
      supersedes: clone(custody.supersedes),
    };
  }
  if (projection.integrity && typeof projection.integrity === "object") {
    delete projection.integrity.content_digest;
  }
  return projection;
}

export function artifactContentDigest(artifact) {
  return canonicalDigest(deliveryArtContentProjection(artifact));
}

export function architectureScopeFingerprint(artifact) {
  return canonicalDigest({
    schema_version: artifact.schema_version,
    artifact_type: artifact.artifact_type,
    delivery_id: artifact.delivery_id,
    covered_work_item_ids: artifact.covered_work_item_ids,
    source_snapshot: artifact.source_snapshot,
    architecture: artifact.architecture,
    conformance_plan: artifact.conformance_plan,
    decision_status: artifact.decision?.status,
  });
}

export function architectureDecisionFingerprint(artifact) {
  return canonicalDigest({
    schema_version: artifact.schema_version,
    artifact_type: artifact.artifact_type,
    delivery_id: artifact.delivery_id,
    covered_work_item_ids: artifact.covered_work_item_ids,
    architecture: artifact.architecture,
    conformance_plan: artifact.conformance_plan ?? null,
    decision: {
      status: artifact.decision?.status,
      rationale: artifact.decision?.rationale ?? null,
    },
  });
}

export function workStartScopeFingerprint(artifact) {
  return canonicalDigest({
    schema_version: artifact.schema_version,
    artifact_type: artifact.artifact_type,
    delivery_id: artifact.delivery_id,
    covered_work_item_ids: artifact.covered_work_item_ids,
    landing_unit: artifact.landing_unit,
    architecture: artifact.architecture,
    source_snapshot: artifact.source_snapshot,
    invalidation_inputs: artifact.invalidation_inputs,
  });
}

export function reviewPacketReadinessSubjectDigest(artifact) {
  const projection = clone(artifact);
  delete projection.custody;
  delete projection.finalized_at;
  delete projection.integrity;
  if (projection.readiness && typeof projection.readiness === "object") {
    delete projection.readiness.evaluated_at;
    delete projection.readiness.receipt_refs;
    delete projection.readiness.subject_digest;
  }
  return canonicalDigest(projection);
}

function schemaErrors(artifact) {
  const validator = VALIDATORS.get(artifact?.artifact_type);
  if (!validator) {
    return [`unsupported artifact_type ${JSON.stringify(artifact?.artifact_type)}`];
  }
  if (validator(artifact)) {
    return [];
  }
  return (validator.errors ?? []).map((error) => {
    const location = error.instancePath || "<root>";
    return `${location}: ${error.message}`;
  });
}

export function validateDeliveryArtReviewPacketEvidence(evidence) {
  const valid = REVIEW_PACKET_EVIDENCE_VALIDATOR(evidence);
  return {
    errors: valid
      ? []
      : (REVIEW_PACKET_EVIDENCE_VALIDATOR.errors ?? []).map((error) => {
          const location = error.instancePath || "<root>";
          return `${location}: ${error.message}`;
        }),
    valid: Boolean(valid),
  };
}

function commonSemanticErrors(artifact) {
  const errors = [];
  const expectedDigest = artifactContentDigest(artifact);
  if (artifact?.integrity?.content_digest !== expectedDigest) {
    errors.push(`integrity.content_digest must equal ${expectedDigest}`);
  }
  if (artifact?.custody?.state === "durable") {
    const digestHex = expectedDigest.slice("sha256:".length);
    if (!String(artifact?.custody?.uri ?? "").includes(digestHex)) {
      errors.push("durable custody URI must include the full content digest");
    }
    if (
      artifact?.custody?.backend === "wgcf-artifact-registry" &&
      !/^wgcf:\/\/artifacts\/delivery-art\/sha256\/[0-9a-f]{64}$/.test(
        String(artifact.custody.uri ?? ""),
      )
    ) {
      errors.push("durable custody URI must be an opaque WGCF Delivery ART reference");
    }
    if (artifact?.custody?.backend === "wgcf-artifact-registry") {
      errors.push(
        ...referenceDigestErrors(
          artifact.custody?.receipt_ref?.uri,
          artifact.custody?.receipt_ref?.digest,
          "custody.receipt_ref.uri",
        ),
      );
    }
  }
  if (artifact?.custody?.supersedes) {
    errors.push(
      ...referenceDigestErrors(
        artifact.custody.supersedes.uri,
        artifact.custody.supersedes.digest,
        "custody.supersedes.uri",
      ),
    );
  }
  return errors;
}

function custodyReceiptSemanticErrors(receipt) {
  const errors = [];
  const receiptToken = typeof receipt.receipt_id === "string"
    ? receipt.receipt_id.replace(/^artifact-custody-receipt:/, "")
    : null;
  if (
    receiptToken &&
    !String(receipt.custody?.uri ?? "").includes(receiptToken)
  ) {
    errors.push("custody receipt URI must include its receipt id");
  }
  errors.push(
    ...referenceDigestErrors(
      receipt.subject?.registry_uri,
      receipt.subject?.content_digest,
      "subject.registry_uri",
    ),
  );
  requireTimeOrder(
    errors,
    "storage.persisted_at",
    receipt.storage?.persisted_at,
    "custody.persisted_at",
    receipt.custody?.persisted_at,
    { strict: true },
  );
  return errors;
}

function architectureConformanceErrors(artifact) {
  const errors = [];
  const covered = normalizedStringSet(artifact.covered_work_item_ids);
  const plan = artifact.conformance_plan ?? {};
  const dimensions = normalizedStringSet(plan.dimensions);
  const applicabilityRows = objectValues(plan.work_item_dimension_applicability);
  const applicabilityIds = applicabilityRows.map((row) => row.work_item_id);
  if (duplicateValues(applicabilityIds).length > 0) {
    errors.push("conformance applicability must contain one row per work item");
  }
  if (!sameStringSet(applicabilityIds, [...covered])) {
    errors.push("conformance applicability must exactly cover architecture work items");
  }

  const applicability = new Map(
    applicabilityRows.map((row) => [
      row.work_item_id,
      normalizedStringSet(row.dimension_ids),
    ]),
  );
  const applicableDimensions = new Set(
    [...applicability.values()].flatMap((entries) => [...entries]),
  );
  if (!sameStringSet([...applicableDimensions], [...dimensions])) {
    errors.push("conformance applicability must exactly cover declared dimensions");
  }
  for (const [workItemId, itemDimensions] of applicability) {
    const unknown = setDifference(itemDimensions, dimensions);
    if (unknown.size > 0) {
      errors.push(
        `conformance applicability for ${workItemId} references unknown dimensions: ${[...unknown].sort().join(", ")}`,
      );
    }
  }

  const protocolApplies = plan.protocol_applicability?.applies === true;
  if (protocolApplies) {
    const missing = setDifference(PROTOCOL_CONFORMANCE_DIMENSIONS, dimensions);
    if (missing.size > 0) {
      errors.push(`protocol conformance is missing dimensions: ${[...missing].sort().join(", ")}`);
    }
  }

  const cases = objectValues(plan.cases);
  const caseIds = cases.map((entry) => entry.id);
  if (duplicateValues(caseIds).length > 0) {
    errors.push("conformance cases must have unique ids");
  }
  const coveredByCases = new Set();
  const dimensionsCoveredByCases = new Set();
  const polaritiesByItem = new Map([...covered].map((item) => [item, new Set()]));
  const mergePolaritiesByItem = new Map([...covered].map((item) => [item, new Set()]));
  const mergePolaritiesByDimension = new Map(
    [...dimensions].map((dimension) => [dimension, new Set()]),
  );
  const mergePolaritiesByPair = new Map();
  for (const [item, itemDimensions] of applicability) {
    for (const dimension of itemDimensions) {
      mergePolaritiesByPair.set(`${item}\u0000${dimension}`, new Set());
    }
  }

  for (const entry of cases) {
    const items = normalizedStringSet(entry.applies_to_work_item_ids);
    const caseDimensions = normalizedStringSet(entry.dimension_ids);
    for (const item of items) {
      coveredByCases.add(item);
    }
    for (const dimension of caseDimensions) {
      dimensionsCoveredByCases.add(dimension);
    }
    const unknownItems = setDifference(items, covered);
    if (unknownItems.size > 0) {
      errors.push(
        `conformance case ${entry.id} references unknown work items: ${[...unknownItems].sort().join(", ")}`,
      );
    }
    const unknownDimensions = setDifference(caseDimensions, dimensions);
    if (unknownDimensions.size > 0) {
      errors.push(
        `conformance case ${entry.id} references unknown dimensions: ${[...unknownDimensions].sort().join(", ")}`,
      );
    }
    for (const item of [...items].filter((value) => covered.has(value))) {
      const outside = setDifference(caseDimensions, applicability.get(item) ?? new Set());
      if (outside.size > 0) {
        errors.push(
          `conformance case ${entry.id} is outside applicability for ${item}: ${[...outside].sort().join(", ")}`,
        );
      }
      polaritiesByItem.get(item)?.add(entry.polarity);
      if (entry.target_readiness === "merge-ready") {
        mergePolaritiesByItem.get(item)?.add(entry.polarity);
        for (const dimension of caseDimensions) {
          mergePolaritiesByDimension.get(dimension)?.add(entry.polarity);
          mergePolaritiesByPair.get(`${item}\u0000${dimension}`)?.add(entry.polarity);
        }
      }
    }
  }

  if (plan.required === true) {
    if (!sameStringSet([...coveredByCases], [...covered])) {
      errors.push("required conformance cases must exactly cover architecture work items");
    }
    if (!sameStringSet([...dimensionsCoveredByCases], [...dimensions])) {
      errors.push("required conformance cases must exactly cover declared dimensions");
    }
    for (const [item, polarities] of polaritiesByItem) {
      if (!sameStringSet([...polarities], ["positive", "negative"])) {
        errors.push(`required conformance plan needs positive and negative cases for ${item}`);
      }
    }
  }
  if (protocolApplies) {
    for (const [item, polarities] of mergePolaritiesByItem) {
      if (!sameStringSet([...polarities], ["positive", "negative"])) {
        errors.push(`protocol work item needs positive and negative merge-ready cases: ${item}`);
      }
    }
    for (const dimension of PROTOCOL_CONFORMANCE_DIMENSIONS) {
      const polarities = mergePolaritiesByDimension.get(dimension) ?? new Set();
      if (!sameStringSet([...polarities], ["positive", "negative"])) {
        errors.push(`protocol dimension needs positive and negative merge-ready cases: ${dimension}`);
      }
    }
    for (const [pair, polarities] of mergePolaritiesByPair) {
      if (!sameStringSet([...polarities], ["positive", "negative"])) {
        errors.push(
          `protocol work-item/dimension pair needs positive and negative merge-ready cases: ${pair.replace("\u0000", "/")}`,
        );
      }
    }
  }

  const claims = objectValues(plan.git_causality?.claims);
  const claimIds = claims.map((claim) => claim.id);
  if (duplicateValues(claimIds).length > 0) {
    errors.push("Git-causality claims must have unique ids");
  }
  for (const claim of claims) {
    const claimItems = normalizedStringSet(claim.applies_to_work_item_ids);
    const claimDimensions = normalizedStringSet(claim.dimension_ids);
    for (const item of claimItems) {
      if (!covered.has(item)) {
        errors.push(`Git-causality claim ${claim.id} references unknown work item ${item}`);
        continue;
      }
      const outside = setDifference(claimDimensions, applicability.get(item) ?? new Set());
      if (outside.size > 0) {
        errors.push(
          `Git-causality claim ${claim.id} is outside applicability for ${item}: ${[...outside].sort().join(", ")}`,
        );
      }
      for (const dimension of [...claimDimensions].filter((value) =>
        (applicability.get(item) ?? new Set()).has(value))) {
        const realGitPolarities = new Set(
          cases
            .filter((entry) =>
              entry.target_readiness === "merge-ready" &&
              entry.fidelity === "real-git" &&
              stringValues(entry.applies_to_work_item_ids).includes(item) &&
              stringValues(entry.dimension_ids).includes(dimension))
            .map((entry) => entry.polarity),
        );
        if (!sameStringSet([...realGitPolarities], ["positive", "negative"])) {
          errors.push(
            `Git-causality claim requires positive and negative real-git cases: ${item}/${dimension}`,
          );
        }
      }
    }
  }
  return errors;
}

function architectureSemanticErrors(artifact, { originalHandoffs = false } = {}) {
  const errors = [];
  const deliveryNumber = entityNumber(artifact.delivery_id, "delivery");
  if (!identifierScopedTo(artifact.artifact_id, "architecture-packet", artifact.delivery_id)) {
    errors.push("artifact_id must be scoped to delivery_id");
  }
  if (artifact.scope_fingerprint !== architectureScopeFingerprint(artifact)) {
    errors.push("scope_fingerprint does not match the architecture scope projection");
  }
  const runtimeBoundaries = objectValues(artifact.architecture?.runtime_boundaries);
  const runtimeOwnerIds = runtimeBoundaries.map((boundary) => boundary.owner_repo);
  if (duplicateValues(runtimeOwnerIds).length > 0) {
    errors.push("architecture runtime boundaries must contain one entry per owner repo");
  }
  const usesCapabilityBoundaries = runtimeBoundaries.length > 0 &&
    runtimeBoundaries.every((boundary) =>
      Object.hasOwn(boundary, "allowed_capability_ids") &&
      Object.hasOwn(boundary, "prohibited_capability_ids"));
  if (usesCapabilityBoundaries) {
    const orchestration = installationArchitectureRuntimeBoundaries.find(
      (boundary) => boundary.owner_repo === orchestrationOwner,
    );
    const allowedByOwner = new Map(
      runtimeBoundaries.map((boundary) => [
        boundary.owner_repo,
        new Set(stringValues(boundary.allowed_capability_ids)),
      ]),
    );
    const prohibitedByOwner = new Map(
      runtimeBoundaries.map((boundary) => [
        boundary.owner_repo,
        new Set(stringValues(boundary.prohibited_capability_ids)),
      ]),
    );
    if (!allowedByOwner.get(durableCustodyOwner)?.has(persistCapability)) {
      errors.push(
        "architecture runtime boundaries must assign durable artifact persistence to workspace-governance-control-fabric",
      );
    }
    if (
      !orchestration.allowed_capability_ids.every((capability) =>
        allowedByOwner.get(orchestrationOwner)?.has(capability))
    ) {
      errors.push(
        "architecture runtime boundaries must assign artifact authorship, WGCF submission, and safe OpenProject reference projection to operator-orchestration-service",
      );
    }
    if (
      !orchestration.prohibited_capability_ids.every((capability) =>
        prohibitedByOwner.get(orchestrationOwner)?.has(capability))
    ) {
      errors.push(
        "architecture runtime boundaries must prohibit OOS artifact persistence and canonical OpenProject content projection",
      );
    }
    for (const [ownerRepo, capabilityIds] of allowedByOwner) {
      if (ownerRepo !== durableCustodyOwner && capabilityIds.has(persistCapability)) {
        errors.push(
          "architecture runtime boundaries may assign durable artifact persistence only to workspace-governance-control-fabric",
        );
      }
      if (capabilityIds.has(projectContentCapability)) {
        errors.push(
          "architecture runtime boundaries must not allow canonical artifact content projection to OpenProject",
        );
      }
    }
  }
  const covered = stringValues(artifact.covered_work_item_ids);
  const ownerMap = objectValues(artifact.architecture?.descendant_owner_map);
  const ownerIds = ownerMap.map((entry) => entry.work_item_id);
  if (!sameStringSet(covered, ownerIds) || new Set(ownerIds).size !== ownerIds.length) {
    errors.push("architecture descendant owner map must exactly cover each work item once");
  }
  const sourceRevisions = objectValues(
    artifact.source_snapshot?.repo_revisions,
  );
  const sourceRepos = sourceRevisions.map((entry) => entry.repo);
  const sourceRevisionByRepo = new Map(
    sourceRevisions.map((entry) => [entry.repo, entry.commit]),
  );
  const ownerRepos = ownerMap.map((entry) => entry.owner_repo);
  const ownerRepoSet = new Set(ownerRepos);
  if (duplicateValues(sourceRepos).length > 0) {
    errors.push("architecture source revisions must contain one entry per owner repo");
  }
  if (!sameStringSet(sourceRepos, ownerRepos)) {
    errors.push("architecture source revisions must exactly cover descendant owner repos");
  }

  if (
    deliveryNumber !== null &&
    openProjectWorkPackageNumber(artifact.source_snapshot?.art_ref) !== deliveryNumber
  ) {
    errors.push("architecture source snapshot must reference its Delivery initiative");
  }

  const parentByItem = new Map();
  const roots = [];
  for (const entry of ownerMap) {
    parentByItem.set(entry.work_item_id, entry.parent_work_item_id);
    if (entry.parent_work_item_id === null) {
      roots.push(entry.work_item_id);
    } else if (!covered.includes(entry.parent_work_item_id)) {
      errors.push(
        `architecture descendant ${entry.work_item_id} references unknown parent ${entry.parent_work_item_id}`,
      );
    }
  }
  if (ownerMap.length > 0 && roots.length === 0) {
    errors.push("architecture descendant owner map must contain at least one root");
  }
  const parentWalkComplete = new Set();
  const parentCycleNodes = new Set();
  for (const start of parentByItem.keys()) {
    const chain = [];
    const positions = new Map();
    let current = start;
    while (typeof current === "string" && parentByItem.has(current)) {
      if (positions.has(current)) {
        for (const member of chain.slice(positions.get(current))) {
          parentCycleNodes.add(member);
        }
        break;
      }
      if (parentWalkComplete.has(current)) {
        break;
      }
      positions.set(current, chain.length);
      chain.push(current);
      current = parentByItem.get(current);
    }
    for (const member of chain) {
      parentWalkComplete.add(member);
    }
  }
  if (parentCycleNodes.size > 0) {
    errors.push(
      `architecture descendant parent links must be acyclic: ${[...parentCycleNodes].sort().join(", ")}`,
    );
  }

  const ownerByItem = new Map(
    ownerMap.map((entry) => [entry.work_item_id, entry.owner_repo]),
  );
  if (artifact.schema_version === 1) {
    const dag = artifact.architecture?.dependency_merge_dag ?? {};
    if (!sameStringSet(covered, dag.nodes)) {
      errors.push("architecture dependency graph nodes must exactly cover the work items");
    }
    const nodes = normalizedStringSet(dag.nodes);
    const precedenceEdges = [];
    for (const edge of objectValues(dag.edges)) {
      if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
        errors.push("architecture dependency graph contains an unknown endpoint");
        continue;
      }
      const before = edge.relation === "depends_on" ? edge.to : edge.from;
      const after = edge.relation === "depends_on" ? edge.from : edge.to;
      precedenceEdges.push([before, after]);
    }
    if (!graphIsAcyclic(nodes, precedenceEdges)) {
      errors.push("architecture dependency graph must be acyclic");
    }

    const mergeOrder = stringValues(dag.merge_order);
    const ownerRepoSet = normalizedStringSet(ownerRepos);
    if (
      duplicateValues(mergeOrder).length > 0 ||
      !sameStringSet(mergeOrder, [...ownerRepoSet])
    ) {
      errors.push("architecture merge order must exactly cover descendant owner repos");
    } else {
      const positions = new Map(mergeOrder.map((repo, index) => [repo, index]));
      for (const [before, after] of precedenceEdges) {
        const beforeRepo = ownerByItem.get(before);
        const afterRepo = ownerByItem.get(after);
        if (
          beforeRepo &&
          afterRepo &&
          beforeRepo !== afterRepo &&
          positions.get(beforeRepo) >= positions.get(afterRepo)
        ) {
          errors.push(
            `architecture merge order violates ${before} before ${after}: ${beforeRepo} must precede ${afterRepo}`,
          );
        }
      }
    }
  }

  if ([2, 3, 4, 5, 6].includes(artifact.schema_version)) {
    const executionPlanByWorkItem = new Map();
    const emittedGateAuthorities = new Map();
    let combinedScheduleEdges = [];
    let workPrecedenceEdges = [];
    if (artifact.schema_version === 2) {
      const workGraph = artifact.architecture?.work_dependency_graph ?? {};
      const workNodes = normalizedStringSet(workGraph.nodes);
      if (!sameStringSet(covered, [...workNodes])) {
        errors.push("architecture work dependency graph nodes must exactly cover the work items");
      }
      const workEdges = [];
      for (const edge of objectValues(workGraph.edges)) {
        const before = edge.prerequisite_work_item_id;
        const after = edge.dependent_work_item_id;
        if (!workNodes.has(before) || !workNodes.has(after)) {
          errors.push("architecture work dependency graph contains an unknown endpoint");
          continue;
        }
        workEdges.push([before, after]);
      }
      if (!graphIsAcyclic(workNodes, workEdges)) {
        errors.push("architecture work dependency graph must be acyclic");
      }
      workPrecedenceEdges = workEdges;
    } else {
      const executionPlan = objectValues(
        artifact.architecture?.work_item_execution_plan,
      );
      const executionPlanIds = executionPlan
        .map((entry) => entry.work_item_id)
        .filter((workItemId) => typeof workItemId === "string");
      if (duplicateValues(executionPlanIds).length > 0) {
        errors.push("architecture work item execution plan must contain one entry per work item");
      }
      if (!sameStringSet(executionPlanIds, covered)) {
        errors.push("architecture work item execution plan must exactly cover the work items");
      }

      const workNodes = normalizedStringSet(covered);
      const startEdges = [];
      combinedScheduleEdges = [];
      for (const entry of executionPlan) {
        const workItemId = entry.work_item_id;
        if (typeof workItemId !== "string") {
          continue;
        }
        executionPlanByWorkItem.set(workItemId, entry);
        const startPrerequisites = normalizedStringSet(
          entry.start_after_work_item_ids,
        );
        const closePrerequisites = normalizedStringSet(
          entry.close_after_work_item_ids,
        );
        const repeatedPrerequisites = setIntersection(
          startPrerequisites,
          closePrerequisites,
        );
        if (repeatedPrerequisites.size > 0) {
          errors.push(
            `architecture execution plan ${workItemId} repeats prerequisites across start_after and close_after: ${[...repeatedPrerequisites].sort().join(", ")}`,
          );
        }
        const allPrerequisites = new Set([
          ...startPrerequisites,
          ...closePrerequisites,
        ]);
        const unknownPrerequisites = setDifference(allPrerequisites, workNodes);
        if (unknownPrerequisites.size > 0) {
          errors.push(
            `architecture execution plan ${workItemId} references unknown prerequisite work items: ${[...unknownPrerequisites].sort().join(", ")}`,
          );
        }
        if (allPrerequisites.has(workItemId)) {
          errors.push(`architecture execution plan ${workItemId} cannot depend on itself`);
        }
        const validStartPrerequisites = setDifference(
          setDifference(startPrerequisites, unknownPrerequisites),
          new Set([workItemId]),
        );
        const validClosePrerequisites = setDifference(
          setDifference(closePrerequisites, unknownPrerequisites),
          new Set([workItemId]),
        );
        startEdges.push(
          ...[...validStartPrerequisites].map((prerequisite) => [prerequisite, workItemId]),
        );
        combinedScheduleEdges.push(
          ...[...new Set([
            ...validStartPrerequisites,
            ...validClosePrerequisites,
          ])].map((prerequisite) => [prerequisite, workItemId]),
        );
        for (const gateId of stringValues(entry.emits_human_gate_ids)) {
          const authorities = emittedGateAuthorities.get(gateId) ?? [];
          authorities.push(workItemId);
          emittedGateAuthorities.set(gateId, authorities);
        }
      }
      if (!graphIsAcyclic(workNodes, startEdges)) {
        errors.push("architecture work item execution plan start prerequisites must be acyclic");
      }
      if (!graphIsAcyclic(workNodes, combinedScheduleEdges)) {
        errors.push("architecture work item execution plan has no executable start-and-close schedule");
      }
      workPrecedenceEdges = combinedScheduleEdges;
    }

    const landingUnits = objectValues(artifact.architecture?.landing_units);
    const landingUnitIds = landingUnits.map((unit) => unit.id);
    const landingUnitIdSet = normalizedStringSet(landingUnitIds);
    if (duplicateValues(landingUnitIds).length > 0) {
      errors.push("architecture Landing Unit ids must be unique");
    }
    const assignments = [];
    const landingUnitById = new Map();
    const landingUnitByWorkItem = new Map();
    const sourceBackedIds = new Set();
    for (const unit of landingUnits) {
      landingUnitById.set(unit.id, unit);
      if (unit.source_backed === true && typeof unit.id === "string") {
        sourceBackedIds.add(unit.id);
      }
      for (const workItemId of stringValues(unit.covered_work_item_ids)) {
        assignments.push(workItemId);
        landingUnitByWorkItem.set(workItemId, unit.id);
        if (!covered.includes(workItemId)) {
          errors.push(`architecture Landing Unit ${unit.id} references unknown work item ${workItemId}`);
        }
        const expectedOwner = ownerByItem.get(workItemId);
        if (expectedOwner && unit.owner_repo !== expectedOwner) {
          errors.push(`architecture Landing Unit ${unit.id} owner does not match ${workItemId} owner`);
        }
      }
    }
    if (!sameStringSet(assignments, covered)) {
      errors.push("architecture Landing Units must exactly cover the work items");
    }
    if (duplicateValues(assignments).length > 0) {
      errors.push("architecture Landing Units must assign every work item exactly once");
    }

    const sourceGraph = artifact.architecture?.source_landing_graph ?? {};
    const sourceNodes = normalizedStringSet(sourceGraph.nodes);
    if (!sameStringSet([...sourceNodes], [...sourceBackedIds])) {
      errors.push("architecture source landing graph nodes must exactly cover source-backed Landing Units");
    }
    const sourceEdges = [];
    for (const edge of objectValues(sourceGraph.edges)) {
      const before = edge.prerequisite_landing_unit_id;
      const after = edge.dependent_landing_unit_id;
      if (!sourceNodes.has(before) || !sourceNodes.has(after)) {
        errors.push("architecture source landing graph contains an unknown endpoint");
        continue;
      }
      sourceEdges.push([before, after]);
    }
    if (!graphIsAcyclic(sourceNodes, sourceEdges)) {
      errors.push("architecture source landing graph must be acyclic");
    }

    if (!originalHandoffs && [3, 4, 5, 6].includes(artifact.schema_version)) {
      const handoffs = objectValues(
        artifact.architecture?.evidence_receipt_handoffs,
      );
      const handoffIds = handoffs.map((handoff) => handoff.handoff_id);
      if (duplicateValues(handoffIds).length > 0) {
        errors.push("architecture evidence receipt handoff ids must be unique");
      }
      for (const handoff of handoffs) {
        const producerUnit = landingUnitById.get(
          handoff.producer_landing_unit_id,
        );
        const consumerUnit = landingUnitById.get(
          handoff.consumer_landing_unit_id,
        );
        if (handoff.producer === handoff.consumer) {
          errors.push(`architecture handoff ${handoff.handoff_id} must cross owner repositories`);
        }
        if (!producerUnit) {
          errors.push(`architecture handoff ${handoff.handoff_id} references unknown producer Landing Unit`);
        } else if (producerUnit.owner_repo !== handoff.producer) {
          errors.push(`architecture handoff ${handoff.handoff_id} producer does not own its Landing Unit`);
        }
        if (!consumerUnit) {
          errors.push(`architecture handoff ${handoff.handoff_id} references unknown consumer Landing Unit`);
        } else if (consumerUnit.owner_repo !== handoff.consumer) {
          errors.push(`architecture handoff ${handoff.handoff_id} consumer does not own its Landing Unit`);
        }
        if (!covered.includes(handoff.producer_work_item_id)) {
          errors.push(`architecture handoff ${handoff.handoff_id} references unknown producer work item`);
        } else if (
          landingUnitByWorkItem.get(handoff.producer_work_item_id) !==
          handoff.producer_landing_unit_id
        ) {
          errors.push(`architecture handoff ${handoff.handoff_id} producer work item does not belong to its Landing Unit`);
        }
        if (!covered.includes(handoff.consumer_work_item_id)) {
          errors.push(`architecture handoff ${handoff.handoff_id} references unknown consumer work item`);
        } else if (
          landingUnitByWorkItem.get(handoff.consumer_work_item_id) !==
          handoff.consumer_landing_unit_id
        ) {
          errors.push(`architecture handoff ${handoff.handoff_id} consumer work item does not belong to its Landing Unit`);
        }
        if (
          sourceNodes.has(handoff.producer_landing_unit_id) &&
          sourceNodes.has(handoff.consumer_landing_unit_id) &&
          !graphHasPath(
            sourceEdges,
            handoff.producer_landing_unit_id,
            handoff.consumer_landing_unit_id,
          )
        ) {
          errors.push(`architecture handoff ${handoff.handoff_id} is not ordered from producer to consumer Landing Unit`);
        }
      }
    }

    const gates = objectValues(artifact.architecture?.required_human_gates);
    const earlyHumanGateEdges = [];
    const gateIds = gates.map((gate) => gate.gate_id);
    if (duplicateValues(gateIds).length > 0) {
      errors.push("architecture human gate ids must be unique");
    }
    for (const gate of gates) {
      const authorityWorkItemId = gate.authority_work_item_id;
      if (!covered.includes(authorityWorkItemId)) {
        errors.push(`architecture human gate ${gate.gate_id} references unknown authority work item`);
      }
      const expectedOwner = ownerByItem.get(authorityWorkItemId);
      if (expectedOwner && gate.authority_owner_repo !== expectedOwner) {
        errors.push(`architecture human gate ${gate.gate_id} authority owner does not match its work item`);
      }
      const affected = normalizedStringSet(gate.affected_landing_unit_ids);
      if (setDifference(affected, landingUnitIdSet).size > 0) {
        errors.push(`architecture human gate ${gate.gate_id} references unknown Landing Units`);
      }
      if (
        gate.blocked_transition === "before_source_merge" &&
        setDifference(affected, sourceBackedIds).size > 0
      ) {
        errors.push(`architecture human gate ${gate.gate_id} blocks source merge for non-source Landing Units`);
      }
      if (["before_implementation", "before_source_merge"].includes(
        gate.blocked_transition,
      )) {
        const authorityLandingUnitId = landingUnitByWorkItem.get(
          authorityWorkItemId,
        );
        for (const affectedLandingUnitId of affected) {
          if (
            landingUnitIdSet.has(authorityLandingUnitId) &&
            landingUnitIdSet.has(affectedLandingUnitId) &&
            authorityLandingUnitId !== affectedLandingUnitId
          ) {
            earlyHumanGateEdges.push([
              authorityLandingUnitId,
              affectedLandingUnitId,
            ]);
          }
        }
      }
      if ([3, 4, 5, 6].includes(artifact.schema_version)) {
        const evidencePrerequisites = normalizedStringSet(
          gate.evidence_prerequisite_work_item_ids,
        );
        const unknownEvidencePrerequisites = setDifference(
          evidencePrerequisites,
          normalizedStringSet(covered),
        );
        if (unknownEvidencePrerequisites.size > 0) {
          errors.push(
            `architecture human gate ${gate.gate_id} references unknown evidence prerequisite work items: ${[...unknownEvidencePrerequisites].sort().join(", ")}`,
          );
        }
        const authorityPlan = executionPlanByWorkItem.get(authorityWorkItemId) ?? {};
        const authorityPrerequisites = new Set([
          ...stringValues(authorityPlan.start_after_work_item_ids),
          ...stringValues(authorityPlan.close_after_work_item_ids),
        ]);
        const missingAuthorityPrerequisites = setDifference(
          evidencePrerequisites,
          authorityPrerequisites,
        );
        if (missingAuthorityPrerequisites.size > 0) {
          errors.push(
            `architecture human gate ${gate.gate_id} evidence prerequisites are absent from authority work item ${authorityWorkItemId} execution prerequisites: ${[...missingAuthorityPrerequisites].sort().join(", ")}`,
          );
        }
      }
    }

    const combinedLandingEdges = [...sourceEdges];
    for (const [prerequisiteWorkItemId, dependentWorkItemId] of workPrecedenceEdges) {
      const prerequisiteLandingUnitId = landingUnitByWorkItem.get(
        prerequisiteWorkItemId,
      );
      const dependentLandingUnitId = landingUnitByWorkItem.get(
        dependentWorkItemId,
      );
      if (
        landingUnitIdSet.has(prerequisiteLandingUnitId) &&
        landingUnitIdSet.has(dependentLandingUnitId) &&
        prerequisiteLandingUnitId !== dependentLandingUnitId
      ) {
        combinedLandingEdges.push([
          prerequisiteLandingUnitId,
          dependentLandingUnitId,
        ]);
      }
    }
    combinedLandingEdges.push(...earlyHumanGateEdges);
    if (!graphIsAcyclic(landingUnitIdSet, combinedLandingEdges)) {
      errors.push(
        "architecture combined work, source-landing, and early human-gate topology must be acyclic",
      );
    }

    if ([3, 4, 5, 6].includes(artifact.schema_version)) {
      const declaredGateIds = normalizedStringSet(gateIds);
      const emittedGateIds = new Set(emittedGateAuthorities.keys());
      const unknownEmittedGates = setDifference(emittedGateIds, declaredGateIds);
      if (unknownEmittedGates.size > 0) {
        errors.push(
          `architecture work item execution plan emits unknown human gates: ${[...unknownEmittedGates].sort().join(", ")}`,
        );
      }
      const missingEmittedGates = setDifference(declaredGateIds, emittedGateIds);
      if (missingEmittedGates.size > 0) {
        errors.push(
          `architecture work item execution plan must emit every declared human gate: ${[...missingEmittedGates].sort().join(", ")}`,
        );
      }
      const gateById = new Map(gates.map((gate) => [gate.gate_id, gate]));
      for (const [gateId, authorityIds] of emittedGateAuthorities.entries()) {
        if (authorityIds.length !== 1) {
          errors.push(`architecture human gate ${gateId} must be emitted exactly once`);
          continue;
        }
        const gate = gateById.get(gateId);
        if (gate && gate.authority_work_item_id !== authorityIds[0]) {
          errors.push(
            `architecture human gate ${gateId} must be emitted by its authority work item ${gate.authority_work_item_id}`,
          );
        }
      }
      for (const [workItemId, ownerRepo] of ownerByItem.entries()) {
        if (ownerRepo !== "security-architecture") {
          continue;
        }
        if (stringValues(
          executionPlanByWorkItem.get(workItemId)?.emits_human_gate_ids,
        ).length === 0) {
          errors.push(
            `architecture Security-owned work item ${workItemId} must emit at least one explicit human gate`,
          );
        }
      }
    }

    if (artifact.schema_version === 6) {
      const gateById = new Map(gates.map((gate) => [gate.gate_id, gate]));
      const runtimeGateIds = new Set(
        gates
          .filter((gate) => gate.blocked_transition === "before_runtime_activation")
          .map((gate) => gate.gate_id),
      );
      const activationChains = objectValues(
        artifact.architecture?.runtime_activation_chains,
      );
      const activationChainIds = activationChains.map((chain) => chain.chain_id);
      const activationGateIds = activationChains.map((chain) => chain.gate_id);
      if (duplicateValues(activationChainIds).length > 0) {
        errors.push("architecture runtime activation chain ids must be unique");
      }
      if (duplicateValues(activationGateIds).length > 0) {
        errors.push("architecture runtime activation chains must contain one chain per runtime activation gate");
      }
      if (!sameStringSet(activationGateIds, [...runtimeGateIds])) {
        errors.push("architecture runtime activation chains must exactly cover before_runtime_activation gates");
      }
      for (const chain of activationChains) {
        const gate = gateById.get(chain.gate_id);
        if (!gate) {
          continue;
        }
        const commissioningUnits = normalizedStringSet(
          chain.commissioning_landing_unit_ids,
        );
        const affectedUnits = normalizedStringSet(
          gate.affected_landing_unit_ids,
        );
        if (!sameStringSet([...commissioningUnits], [...affectedUnits])) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} commissioning Landing Units must exactly match gate ${chain.gate_id} affected Landing Units`,
          );
        }
        if (!ownerRepoSet.has(chain.source_owner_repo)) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source owner is outside descendant ownership`,
          );
        }
        const sourceEvidence = chain.source_activation_evidence ?? {};
        if (sourceEvidence.repo !== chain.source_owner_repo) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source evidence repo must match its source owner`,
          );
        }
        if (
          sourceEvidence.revision !==
          sourceRevisionByRepo.get(chain.source_owner_repo)
        ) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source evidence revision must match source snapshot revision for ${chain.source_owner_repo}`,
          );
        }
        if (sourceEvidence.observed_posture !== chain.source_activation_posture) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source evidence posture must match its declared source activation posture`,
          );
        }
        const authorityLandingUnitId = landingUnitByWorkItem.get(
          gate.authority_work_item_id,
        );
        for (const commissioningUnitId of commissioningUnits) {
          const commissioningUnit = landingUnitById.get(commissioningUnitId);
          if (commissioningUnit && commissioningUnit.source_backed !== true) {
            errors.push(
              `architecture runtime activation chain ${chain.chain_id} commissioning Landing Unit ${commissioningUnitId} must be source-backed`,
            );
          }
        }
        if (chain.source_activation_posture === "source-ready") {
          for (const commissioningUnitId of commissioningUnits) {
            if (
              sourceNodes.has(authorityLandingUnitId) &&
              sourceNodes.has(commissioningUnitId) &&
              !graphHasPath(sourceEdges, authorityLandingUnitId, commissioningUnitId)
            ) {
              errors.push(
                `architecture runtime activation chain ${chain.chain_id} does not order gate authority before commissioning Landing Unit ${commissioningUnitId}`,
              );
            }
          }
          continue;
        }
        if (chain.source_activation_posture !== "owner-source-change-required") {
          continue;
        }
        const activationUnitId = chain.source_activation_landing_unit_id;
        const activationUnit = landingUnitById.get(activationUnitId);
        if (!activationUnit) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} references unknown source activation Landing Unit ${activationUnitId}`,
          );
          continue;
        }
        if (activationUnit.source_backed !== true) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source activation Landing Unit ${activationUnitId} must be source-backed`,
          );
        }
        if (activationUnit.owner_repo !== chain.source_owner_repo) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} source activation Landing Unit ${activationUnitId} is not owned by ${chain.source_owner_repo}`,
          );
        }
        if (commissioningUnits.has(activationUnitId)) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} must separate source activation from commissioning`,
          );
        }
        if (
          sourceNodes.has(authorityLandingUnitId) &&
          sourceNodes.has(activationUnitId) &&
          !graphHasPath(sourceEdges, authorityLandingUnitId, activationUnitId)
        ) {
          errors.push(
            `architecture runtime activation chain ${chain.chain_id} does not order gate authority before source activation Landing Unit ${activationUnitId}`,
          );
        }
        for (const activationWorkItemId of stringValues(
          activationUnit.covered_work_item_ids,
        )) {
          const activationPlan = executionPlanByWorkItem.get(activationWorkItemId) ?? {};
          const activationPrerequisites = new Set([
            ...stringValues(activationPlan.start_after_work_item_ids),
            ...stringValues(activationPlan.close_after_work_item_ids),
          ]);
          if (!activationPrerequisites.has(gate.authority_work_item_id)) {
            errors.push(
              `architecture runtime activation chain ${chain.chain_id} source activation work item ${activationWorkItemId} must wait for gate authority work item ${gate.authority_work_item_id}`,
            );
          }
        }
        for (const commissioningUnitId of commissioningUnits) {
          if (
            sourceNodes.has(activationUnitId) &&
            sourceNodes.has(commissioningUnitId) &&
            !graphHasPath(sourceEdges, activationUnitId, commissioningUnitId)
          ) {
            errors.push(
              `architecture runtime activation chain ${chain.chain_id} does not order source activation Landing Unit ${activationUnitId} before commissioning Landing Unit ${commissioningUnitId}`,
            );
          }
        }
      }
    }

    if ([5, 6].includes(artifact.schema_version)) {
      for (const conformanceCase of objectValues(
        artifact.conformance_plan?.cases,
      )) {
        const evidenceOwnerId =
          conformanceCase.evidence_owner_landing_unit_id;
        const evidenceOwner = landingUnitById.get(evidenceOwnerId);
        if (!evidenceOwner) {
          errors.push(
            `conformance case ${conformanceCase.id} references unknown evidence-owner Landing Unit ${evidenceOwnerId}`,
          );
          continue;
        }
        const ownerWorkItems = normalizedStringSet(
          evidenceOwner.covered_work_item_ids,
        );
        const orderedOutcomes = new Set(ownerWorkItems);
        for (const ownerWorkItem of ownerWorkItems) {
          for (const candidateWorkItem of covered) {
            if (graphHasPath(
              combinedScheduleEdges,
              ownerWorkItem,
              candidateWorkItem,
            )) {
              orderedOutcomes.add(candidateWorkItem);
            }
          }
        }
        for (const orderedWorkItem of [...orderedOutcomes]) {
          let parentWorkItem = parentByItem.get(orderedWorkItem);
          const visitedParentWorkItems = new Set();
          while (
            typeof parentWorkItem === "string" &&
            !visitedParentWorkItems.has(parentWorkItem)
          ) {
            visitedParentWorkItems.add(parentWorkItem);
            orderedOutcomes.add(parentWorkItem);
            parentWorkItem = parentByItem.get(parentWorkItem);
          }
        }
        for (const applicableWorkItem of stringValues(
          conformanceCase.applies_to_work_item_ids,
        )) {
          if (!orderedOutcomes.has(applicableWorkItem)) {
            errors.push(
              `conformance case ${conformanceCase.id} evidence-owner Landing Unit ${evidenceOwnerId} is not causally ordered before applicable outcome ${applicableWorkItem}`,
            );
          }
        }
      }
    }
  }

  const lifecycle = artifact.architecture?.lifecycle_state_model ?? {};
  const lifecycleStates = normalizedStringSet(lifecycle.states);
  for (const transition of objectValues(lifecycle.transitions)) {
    for (const endpoint of [transition.from, transition.to]) {
      if (typeof endpoint === "string" && !lifecycleStates.has(endpoint)) {
        errors.push(`architecture lifecycle transition references unknown state ${endpoint}`);
      }
    }
  }

  errors.push(...architectureConformanceErrors(artifact));

  if (artifact.decision?.status === "blocked-pending-architecture-decision") {
    const openDecisions = objectValues(
      artifact.architecture?.contradictions_open_decisions,
    ).filter((entry) => entry.status === "open");
    if (openDecisions.length === 0) {
      errors.push("blocked architecture decision must identify an open decision");
    }
  }
  if (artifact.decision?.status !== "draft") {
    requireTimeOrder(
      errors,
      "created_at",
      artifact.created_at,
      "decision.decided_at",
      artifact.decision?.decided_at,
    );
    requireTimeOrder(
      errors,
      "source_snapshot.captured_at",
      artifact.source_snapshot?.captured_at,
      "decision.decided_at",
      artifact.decision?.decided_at,
    );
    if (artifact.custody?.state === "durable") {
      requireTimeOrder(
        errors,
        "decision.decided_at",
        artifact.decision?.decided_at,
        "custody.persisted_at",
        artifact.custody?.persisted_at,
      );
    }
  }
  return errors;
}

function workStartSemanticErrors(artifact) {
  const errors = [];
  if (!identifierScopedTo(artifact.artifact_id, "work-start", artifact.delivery_id)) {
    errors.push("artifact_id must be scoped to delivery_id");
  }
  if (artifact.scope_fingerprint !== workStartScopeFingerprint(artifact)) {
    errors.push("scope_fingerprint does not match the work-start scope projection");
  }
  const deliveryNumber = entityNumber(artifact.delivery_id, "delivery");
  const allowedSourceIds = new Set([
    deliveryNumber,
    ...stringValues(artifact.covered_work_item_ids)
      .map((value) => entityNumber(value, "work-item")),
  ].filter(Boolean));
  if (!allowedSourceIds.has(openProjectWorkPackageNumber(artifact.source_snapshot?.art_ref))) {
    errors.push("work-start source snapshot must reference its Delivery initiative or covered work item");
  }
  errors.push(
    ...referenceDigestErrors(
      artifact.architecture?.packet_ref,
      artifact.architecture?.packet_digest,
      "architecture.packet_ref",
    ),
  );

  if (SOURCE_BACKED_DECISIONS.has(artifact.landing_unit?.decision)) {
    const ownerRepos = stringValues(artifact.landing_unit?.owner_repos);
    const branchPlan = objectValues(artifact.landing_unit?.branch_plan);
    const sourceRevisions = objectValues(artifact.source_snapshot?.repo_revisions);
    const branchRepos = branchPlan.map((entry) => entry.repo);
    const revisionRepos = sourceRevisions.map((entry) => entry.repo);
    if (duplicateValues(ownerRepos).length > 0) {
      errors.push("work-start owner repos must be unique");
    }
    if (duplicateValues(branchRepos).length > 0) {
      errors.push("work-start branch plan must contain one entry per repo");
    }
    if (duplicateValues(revisionRepos).length > 0) {
      errors.push("work-start source revisions must contain one entry per repo");
    }
    if (!sameStringSet(ownerRepos, branchRepos)) {
      errors.push("work-start branch plan must exactly cover owner repos");
    }
    if (!sameStringSet(ownerRepos, revisionRepos)) {
      errors.push("work-start source revisions must exactly cover owner repos");
    }
    const sourceByRepo = new Map(sourceRevisions.map((entry) => [entry.repo, entry]));
    for (const planned of branchPlan) {
      const source = sourceByRepo.get(planned.repo);
      if (source && source.base_ref !== planned.base_ref) {
        errors.push(`work-start base ref does not match source snapshot for ${planned.repo}`);
      }
      if (source && source.commit !== planned.base_commit) {
        errors.push(`work-start base commit does not match source snapshot for ${planned.repo}`);
      }
    }
  }
  if (!sameStringSet(artifact.invalidation_inputs, REQUIRED_INVALIDATION_INPUTS)) {
    errors.push("work-start invalidation inputs must contain the complete declared set");
  }
  if (
    artifact.architecture?.readiness === "architecture-ready" &&
    (!artifact.architecture.packet_ref || !artifact.architecture.packet_digest)
  ) {
    errors.push("architecture-ready work-start requires packet ref and digest");
  }
  if (
    artifact.architecture?.readiness !== "architecture-ready" &&
    (artifact.architecture?.packet_ref || artifact.architecture?.packet_digest)
  ) {
    errors.push("blocked or not-required architecture must not claim packet evidence");
  }
  if (artifact.readiness?.level !== "draft") {
    requireTimeOrder(
      errors,
      "created_at",
      artifact.created_at,
      "readiness.evaluated_at",
      artifact.readiness?.evaluated_at,
    );
    requireTimeOrder(
      errors,
      "source_snapshot.captured_at",
      artifact.source_snapshot?.captured_at,
      "readiness.evaluated_at",
      artifact.readiness?.evaluated_at,
    );
    requireTimeOrder(
      errors,
      "readiness.evaluated_at",
      artifact.readiness?.evaluated_at,
      "custody.persisted_at",
      artifact.custody?.persisted_at,
    );
  }
  return errors;
}

function allEvidenceEntries(packet) {
  const evidence = packet.evidence ?? {};
  return [
    ...(evidence.changed_surfaces ?? []),
    ...(evidence.tests ?? []),
    ...(evidence.validations ?? []),
    ...(evidence.runtime_and_live ?? []),
    ...(evidence.security_and_trust ?? []),
  ];
}

function reviewPacketSemanticErrors(packet) {
  const errors = [];
  if (!identifierScopedTo(packet.packet_id, "review-packet", packet.delivery_id)) {
    errors.push("packet_id must be scoped to delivery_id");
  }
  errors.push(
    ...referenceDigestErrors(
      packet.work_start?.artifact_ref,
      packet.work_start?.artifact_digest,
      "work_start.artifact_ref",
    ),
  );
  const evidenceEntries = allEvidenceEntries(packet);
  const evidenceIds = evidenceEntries.map((entry) => entry.id);
  if (new Set(evidenceIds).size !== evidenceIds.length) {
    errors.push("Review Packet evidence ids must be globally unique");
  }
  const covered = stringValues(packet.covered_work_item_ids);
  const mappings = objectValues(packet.evidence?.acceptance_mapping);
  const mappedItems = mappings.map((entry) => entry.work_item_id);
  if (duplicateValues(mappedItems).length > 0) {
    errors.push("Review Packet acceptance mapping must contain one row per work item");
  }
  if (!sameStringSet(covered, mappedItems)) {
    errors.push("Review Packet acceptance mapping must exactly cover work items");
  }
  const evidenceIdSet = new Set(evidenceIds);
  for (const mapping of mappings) {
    const itemNumber = entityNumber(mapping.work_item_id, "work-item");
    if (
      itemNumber !== null &&
      openProjectWorkPackageNumber(mapping.acceptance_ref) !== itemNumber
    ) {
      errors.push(
        `acceptance mapping for ${mapping.work_item_id} must reference the same OpenProject work item`,
      );
    }
    for (const evidenceId of mapping.evidence_ids ?? []) {
      if (!evidenceIdSet.has(evidenceId)) {
        errors.push(`acceptance mapping references unknown evidence ${evidenceId}`);
      }
    }
  }
  for (const entry of evidenceEntries) {
    if (entry.result === "fail") {
      errors.push(`required evidence ${entry.id} failed`);
    }
    if (
      entry.result === "not_applicable" &&
      (!entry.not_applicable_reason || !entry.authority_ref)
    ) {
      errors.push(`not-applicable evidence ${entry.id} requires reason and authority`);
    }
  }

  const decision = packet.landing_unit?.decision;
  const evidenceKind = packet.landing_unit?.evidence_kind;
  const repos = objectValues(packet.landing_unit?.repos);
  const repoNames = repos.map((entry) => entry.repo_name);
  if (duplicateValues(repoNames).length > 0) {
    errors.push("Review Packet landing repos must contain one entry per repo");
  }
  if (decision === "non_source_child") {
    if (!["pending", "non_source_evidence"].includes(evidenceKind)) {
      errors.push("non-source Landing Units may use only pending or non-source evidence");
    }
    if (repos.length > 0) {
      errors.push("non-source Landing Units must not declare source repositories");
    }
    if (objectValues(packet.evidence?.changed_surfaces).length > 0) {
      errors.push("non-source Landing Units must not declare changed source surfaces");
    }
  } else if (SOURCE_BACKED_DECISIONS.has(decision) && evidenceKind === "non_source_evidence") {
    errors.push("source-backed Landing Units must not use non-source evidence");
  }

  const repoByName = new Map(
    repos.map((entry) => [entry.repo_name, entry]),
  );
  for (const surface of packet.evidence?.changed_surfaces ?? []) {
    const repo = repoByName.get(surface.repo);
    if (!repo || !(repo.changed_files ?? []).includes(surface.path)) {
      errors.push(`changed surface ${surface.id} is not present in exact repo evidence`);
    }
  }

  const expectedSourceRevisions = new Set(
    repos.map((entry) => `${entry.repo_name}\u0000${entry.head_commit}`),
  );
  for (const entry of evidenceResults(packet)) {
    const revisions = objectValues(entry.source_revisions);
    const revisionRepos = revisions.map((revision) => revision.repo);
    if (duplicateValues(revisionRepos).length > 0) {
      errors.push(`evidence ${entry.id} must contain one source revision per repo`);
    }
    const declaredSourceRevisions = new Set(
      revisions.map((revision) => `${revision.repo}\u0000${revision.commit}`),
    );
    if (
      SOURCE_BACKED_DECISIONS.has(decision) &&
      entry.result === "pass" &&
      !sameStringSet([...declaredSourceRevisions], [...expectedSourceRevisions])
    ) {
      errors.push(`passing evidence ${entry.id} must bind every exact landing-unit source head`);
    }
    if (decision === "non_source_child" && declaredSourceRevisions.size > 0) {
      errors.push(`non-source evidence ${entry.id} must not declare source revisions`);
    }
  }

  requireTimeOrder(
    errors,
    "created_at",
    packet.created_at,
    "readiness.evaluated_at",
    packet.readiness?.evaluated_at,
  );
  if (packet.status === "finalized") {
    const expectedSubjectDigest = reviewPacketReadinessSubjectDigest(packet);
    if (packet.readiness?.subject_digest !== expectedSubjectDigest) {
      errors.push(`readiness.subject_digest must equal ${expectedSubjectDigest}`);
    }
    requireTimeOrder(
      errors,
      "readiness.evaluated_at",
      packet.readiness?.evaluated_at,
      "finalized_at",
      packet.finalized_at,
    );
    requireTimeOrder(
      errors,
      "finalized_at",
      packet.finalized_at,
      "custody.persisted_at",
      packet.custody?.persisted_at,
    );
  }

  if (evidenceKind === "approved_direct_land") {
    const cutoff = Math.max(
      ...[
        packet.readiness?.evaluated_at,
        packet.finalized_at,
        packet.custody?.persisted_at,
      ]
        .map(timestamp)
        .filter((value) => value !== null),
    );
    const validAuthority = Number.isFinite(cutoff) && objectValues(packet.exceptions)
      .some((exception) =>
        exception.kind === "direct-land" &&
        timestamp(exception.expires_at) !== null &&
        timestamp(exception.expires_at) > cutoff);
    if (!validAuthority) {
      errors.push(
        "approved direct land requires an exception valid through readiness, finalization, and durable custody",
      );
    }
  }
  return errors;
}

function receiptSemanticErrors(receipt) {
  const errors = [];
  const subjectPrefixes = {
    art_review_packet: "review-packet",
    delivery_art_architecture_packet: "architecture-packet",
    delivery_art_work_start_record: "work-start",
  };
  const subjectPrefix = subjectPrefixes[receipt.subject?.artifact_type];
  if (
    subjectPrefix &&
    !identifierScopedTo(receipt.subject?.artifact_id, subjectPrefix, receipt.delivery_id)
  ) {
    errors.push("readiness receipt subject id must be scoped to delivery_id");
  }
  const receiptToken = typeof receipt.receipt_id === "string"
    ? receipt.receipt_id.split(":", 2)[1]
    : null;
  if (
    receiptToken &&
    !String(receipt.custody?.uri ?? "").includes(`art-readiness-receipt-${receiptToken}-`)
  ) {
    errors.push("readiness receipt custody URI must include its receipt id");
  }
  const deliveryNumber = entityNumber(receipt.delivery_id, "delivery");
  if (
    deliveryNumber !== null &&
    receipt.readiness?.target_scope !== `art:delivery-${deliveryNumber}`
  ) {
    errors.push("readiness receipt target scope must match its Delivery initiative");
  }
  const findings = objectValues(receipt.findings);
  const findingIds = findings.map((finding) => finding.id);
  if (duplicateValues(findingIds).length > 0) {
    errors.push("readiness receipt findings must have unique ids");
  }
  if (
    receipt.readiness?.outcome === "ready" &&
    receipt.readiness?.mutation_allowed !== true
  ) {
    errors.push("ready receipt must permit mutation");
  }
  if (
    receipt.readiness?.outcome === "ready" &&
    findings.some((finding) => ["blocker", "error"].includes(finding.severity))
  ) {
    errors.push("ready receipt must not contain blocker or error findings");
  }
  if (receipt.readiness?.outcome !== "ready" && findings.length === 0) {
    errors.push("non-ready receipt must identify at least one finding");
  }
  if (
    receipt.readiness?.outcome === "blocked" &&
    !findings.some((finding) => ["blocker", "error"].includes(finding.severity))
  ) {
    errors.push("blocked receipt must identify a blocker or error finding");
  }
  requireTimeOrder(
    errors,
    "readiness.evaluated_at",
    receipt.readiness?.evaluated_at,
    "custody.persisted_at",
    receipt.custody?.persisted_at,
  );
  return errors;
}

export function validateDeliveryArtArtifact(artifact) {
  const errors = [
    ...canonicalJsonErrors(artifact),
    ...schemaErrors(artifact),
  ];
  if (errors.length === 0) {
    errors.push(...deliveryArtSemanticErrors(artifact));
  }
  return {
    artifact_type: artifact?.artifact_type ?? null,
    content_digest: errors.length === 0 ? artifactContentDigest(artifact) : null,
    errors,
    valid: errors.length === 0,
  };
}

export function validateDeliveryArtHistoricalArchitectureDependency(artifact) {
  const errors = [
    ...canonicalJsonErrors(artifact),
    ...schemaErrors(artifact),
  ];
  if (
    errors.length === 0 &&
    artifact?.artifact_type === "delivery_art_architecture_packet"
  ) {
    errors.push(...commonSemanticErrors(artifact));
  }
  if (
    errors.length === 0 &&
    artifact?.artifact_type !== "delivery_art_architecture_packet"
  ) {
    errors.push("historical dependency validation is limited to Architecture Packets");
  }
  return {
    artifact_type: artifact?.artifact_type ?? null,
    content_digest: errors.length === 0 ? artifactContentDigest(artifact) : null,
    errors,
    valid: errors.length === 0,
  };
}

function deliveryArtSemanticErrors(artifact) {
  const errors = [...commonSemanticErrors(artifact)];
  if (artifact.artifact_type === "delivery_art_architecture_packet") {
    errors.push(...architectureSemanticErrors(artifact));
  } else if (artifact.artifact_type === "delivery_art_work_start_record") {
    errors.push(...workStartSemanticErrors(artifact));
  } else if (artifact.artifact_type === "art_review_packet") {
    errors.push(...reviewPacketSemanticErrors(artifact));
  } else if (artifact.artifact_type === "delivery_art_readiness_receipt") {
    errors.push(...receiptSemanticErrors(artifact));
  } else if (artifact.artifact_type === "delivery_art_custody_receipt") {
    errors.push(...custodyReceiptSemanticErrors(artifact));
  }
  return errors;
}

export function validateDeliveryArtSemanticProjection(artifact) {
  const errors = deliveryArtSemanticErrors(artifact);
  return {
    artifact_type: artifact?.artifact_type ?? null,
    content_digest: errors.length === 0 ? artifactContentDigest(artifact) : null,
    errors,
    valid: errors.length === 0,
  };
}

function dependenciesByRef(artifacts) {
  const byRef = new Map();
  for (const artifact of artifacts) {
    const uri = artifact?.custody?.uri;
    if (typeof uri !== "string") {
      continue;
    }
    const candidates = byRef.get(uri) ?? [];
    candidates.push(artifact);
    byRef.set(uri, candidates);
  }
  return byRef;
}

function assertResolvedReference(errors, byRef, ref, digest, label, expectedType) {
  const candidates = byRef.get(ref) ?? [];
  if (candidates.length === 0) {
    errors.push(`${label} does not resolve`);
    return null;
  }
  if (candidates.length > 1) {
    errors.push(`${label} resolves ambiguously`);
    return null;
  }
  const dependency = candidates[0];
  if (dependency.artifact_type !== expectedType) {
    errors.push(`${label} resolves to ${dependency.artifact_type}, not ${expectedType}`);
    return null;
  }
  if (dependency.integrity?.content_digest !== digest) {
    errors.push(`${label} digest does not match the resolved artifact`);
    return null;
  }
  return dependency;
}

function resolvedArtifactIdentifier(artifact) {
  return artifact?.packet_id ?? artifact?.artifact_id ?? artifact?.receipt_id ?? null;
}

function validateCustodyReceiptBinding(errors, sourceArtifact, receipt, label) {
  const expectedSubject = {
    artifact_id: resolvedArtifactIdentifier(sourceArtifact),
    artifact_type: sourceArtifact.artifact_type,
    content_digest: sourceArtifact.integrity?.content_digest,
    delivery_id: sourceArtifact.delivery_id,
    registry_uri: sourceArtifact.custody?.uri,
  };
  for (const [field, expected] of Object.entries(expectedSubject)) {
    if (receipt.subject?.[field] !== expected) {
      errors.push(`${label} subject.${field} must match the source artifact`);
    }
  }
  requireTimeOrder(
    errors,
    `${label} custody.persisted_at`,
    receipt.custody?.persisted_at,
    "source artifact custody.persisted_at",
    sourceArtifact.custody?.persisted_at,
    { strict: true },
  );
}

function receiptSubjectDigest(artifact, digestKind) {
  if (digestKind === "artifact-content") {
    return artifact?.integrity?.content_digest ?? null;
  }
  if (digestKind === "readiness-subject" && artifact?.artifact_type === "art_review_packet") {
    return reviewPacketReadinessSubjectDigest(artifact);
  }
  return null;
}

// Governance #210 added topology fields without changing the v3 number.
// This diagnostic is only for the pre-release, closed-session detail read.
const handoffCutover = Date.parse("2026-09-30T09:10:07Z");
const topologyFields = new Set([
  "handoff_id", "producer_landing_unit_id", "consumer_landing_unit_id",
  "producer_work_item_id", "consumer_work_item_id", "integration_point",
]);

export function predatesHandoffCutover(timestamp) {
  return typeof timestamp === "string" && Date.parse(timestamp) < handoffCutover;
}

export function isArchivedDevelopmentPlan(plan, receipt) {
  if (plan?.artifact_type !== "delivery_art_architecture_packet" || plan.schema_version !== 3 ||
      plan.decision?.status !== "architecture-ready" || plan.custody?.state !== "durable" ||
      plan.custody.backend !== "wgcf-artifact-registry" ||
      ![plan.created_at, plan.decision.decided_at, plan.custody.persisted_at,
        receipt?.custody?.persisted_at].every(predatesHandoffCutover)) return false;
  const rows = plan.architecture?.evidence_receipt_handoffs;
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row &&
      Object.keys(row).sort().join(",") === "acceptance,artifact,consumer,producer")) return false;
  const check = VALIDATORS.get(plan.artifact_type);
  if (check(plan)) return false;
  const failures = check.errors.filter(error => error.keyword !== "if");
  if (failures.length !== rows.length * topologyFields.size || !failures.every(error =>
    error.keyword === "required" && /^\/architecture\/evidence_receipt_handoffs\/\d+$/.test(error.instancePath) &&
    topologyFields.has(error.params.missingProperty))) return false;
  const errors = canonicalJsonErrors(plan);
  if (errors.length || commonSemanticErrors(plan).length || architectureSemanticErrors(plan, { originalHandoffs: true }).length ||
      receipt.artifact_type !== "delivery_art_custody_receipt" || !validateDeliveryArtArtifact(receipt).valid ||
      receipt.custody.uri !== plan.custody.receipt_ref.uri ||
      receipt.integrity.content_digest !== plan.custody.receipt_ref.digest) return false;
  validateCustodyReceiptBinding(errors, plan, receipt, "archived plan");
  return errors.length === 0;
}

export function validateDeliveryArtReferences(artifact, dependencies = []) {
  return referenceErrors(artifact, dependencies);
}

// Never return an artifact, readiness result or accepted validation from this
// path. Check all other references, including the review's own work start.
export function archivedReviewPlanUri(review, dependencies, plans) {
  if (review.artifact_type !== "art_review_packet" || review.status !== "finalized" ||
      review.custody?.state !== "durable" || review.readiness?.level !== "operating-ready" ||
      ![review.created_at, review.custody.persisted_at].every(predatesHandoffCutover) || plans.size !== 1) return null;
  const [plan] = plans;
  const start = dependencies.find(candidate => candidate.custody?.uri === review.work_start.artifact_ref);
  if (start?.architecture?.readiness !== "architecture-ready" || start.architecture.packet_ref !== plan.custody.uri ||
      referenceErrors(review, dependencies, plan).length) return null;
  return plan.custody.uri;
}

function referenceErrors(artifact, dependencies, archivedPlan = null) {
  const errors = [];
  const seen = new Set();
  const artifacts = [artifact, ...dependencies].filter((candidate) => {
    if (!candidate || typeof candidate !== "object" || seen.has(candidate)) {
      return false;
    }
    seen.add(candidate);
    return true;
  });
  const byRef = dependenciesByRef(artifacts);
  for (const [uri, candidates] of byRef) {
    if (candidates.length > 1) {
      errors.push(`dependency artifact ref ${uri} resolves ambiguously`);
    }
  }

  for (const candidate of artifacts) {
    if (candidate === archivedPlan) continue;
    const validation =
      candidate !== artifact &&
      candidate.artifact_type === "delivery_art_architecture_packet"
        ? validateDeliveryArtHistoricalArchitectureDependency(candidate)
        : validateDeliveryArtArtifact(candidate);
    if (!validation.valid) {
      const identifier = resolvedArtifactIdentifier(candidate) ?? "unknown";
      errors.push(
        ...validation.errors.map((error) =>
          `dependency artifact ${identifier}: ${error}`),
      );
    }
  }

  for (const candidate of artifacts) {
    if (
      ![
        "delivery_art_architecture_packet",
        "delivery_art_work_start_record",
        "art_review_packet",
      ].includes(candidate.artifact_type) ||
      candidate.custody?.state !== "durable" ||
      candidate.custody?.backend !== "wgcf-artifact-registry"
    ) {
      continue;
    }
    const label = candidate === artifact
      ? "custody receipt"
      : `${resolvedArtifactIdentifier(candidate) ?? "dependency"} custody receipt`;
    const receipt = assertResolvedReference(
      errors,
      byRef,
      candidate.custody?.receipt_ref?.uri,
      candidate.custody?.receipt_ref?.digest,
      `${label} ref`,
      "delivery_art_custody_receipt",
    );
    if (receipt) {
      validateCustodyReceiptBinding(errors, candidate, receipt, label);
    }
  }

  if (artifact.artifact_type === "delivery_art_custody_receipt") {
    const subject = artifact.subject ?? {};
    const subjectCandidates = artifacts.filter((candidate) =>
      candidate !== artifact &&
      candidate.artifact_type === subject.artifact_type &&
      resolvedArtifactIdentifier(candidate) === subject.artifact_id &&
      candidate.integrity?.content_digest === subject.content_digest &&
      candidate.custody?.uri === subject.registry_uri);
    if (subjectCandidates.length === 0) {
      errors.push("custody receipt subject does not resolve to its declared source artifact");
    } else if (subjectCandidates.length > 1) {
      errors.push("custody receipt subject resolves ambiguously");
    } else {
      validateCustodyReceiptBinding(
        errors,
        subjectCandidates[0],
        artifact,
        "custody receipt",
      );
    }
  }

  let current = artifact;
  const currentUri = artifact.custody?.uri;
  const visitedSupersessionUris = new Set(
    typeof currentUri === "string" ? [currentUri] : [],
  );
  while (current?.custody?.supersedes) {
    const priorRef = current.custody.supersedes;
    const prior = assertResolvedReference(
      errors,
      byRef,
      priorRef.uri,
      priorRef.digest,
      "custody.supersedes.uri",
      artifact.artifact_type,
    );
    if (!prior) {
      break;
    }
    if (visitedSupersessionUris.has(priorRef.uri)) {
      errors.push("custody supersession chain must be acyclic");
      return errors;
    }
    if (artifact.artifact_type === "delivery_art_custody_receipt") {
      for (const field of ["delivery_id", "artifact_type", "artifact_id"]) {
        if (prior.subject?.[field] !== artifact.subject?.[field]) {
          errors.push(
            `superseded custody receipt subject.${field} must match its replacement`,
          );
        }
      }
    } else {
      if (prior.delivery_id !== artifact.delivery_id) {
        errors.push("superseded artifact delivery id must match its replacement");
      }
      if (resolvedArtifactIdentifier(prior) !== resolvedArtifactIdentifier(artifact)) {
        errors.push("superseded artifact identifier must match its replacement");
      }
    }
    if (prior.custody?.state !== "durable") {
      errors.push("superseded artifact must have durable custody");
    }
    requireTimeOrder(
      errors,
      "superseded custody.persisted_at",
      prior.custody?.persisted_at,
      "replacement custody.persisted_at",
      current.custody?.persisted_at,
      { strict: true },
    );
    visitedSupersessionUris.add(priorRef.uri);
    current = prior;
  }

  const resolveArchitecture = (workStart) => {
    if (workStart.architecture?.readiness !== "architecture-ready") {
      return null;
    }
    const architecture = assertResolvedReference(
      errors,
      byRef,
      workStart.architecture.packet_ref,
      workStart.architecture.packet_digest,
      "work-start architecture packet",
      "delivery_art_architecture_packet",
    );
    if (!architecture) {
      return null;
    }
    if (
      architecture.custody?.state !== "durable" ||
      architecture.custody?.backend !== "wgcf-artifact-registry"
    ) {
      errors.push("work-start architecture packet must resolve to a durable WGCF artifact");
      return null;
    }
    if (architecture.delivery_id !== workStart.delivery_id) {
      errors.push("work-start and architecture packet delivery ids differ");
    }
    if (architecture.decision?.status !== "architecture-ready") {
      errors.push("work-start architecture packet is not architecture-ready");
    }
    const workStartCutoff = workStart.readiness?.evaluated_at ?? workStart.created_at;
    requireTimeOrder(
      errors,
      "architecture decision.decided_at",
      architecture.decision?.decided_at,
      "work-start evaluation",
      workStartCutoff,
    );
    requireTimeOrder(
      errors,
      "architecture custody.persisted_at",
      architecture.custody?.persisted_at,
      "work-start evaluation",
      workStartCutoff,
    );
    const architectureCoverage = normalizedStringSet(architecture.covered_work_item_ids);
    if (
      !stringValues(workStart.covered_work_item_ids)
        .every((workItemId) => architectureCoverage.has(workItemId))
    ) {
      errors.push("work-start coverage is not contained in its architecture packet");
    }
    const workStartCoverage = normalizedStringSet(workStart.covered_work_item_ids);
    const architectureOwners = new Set(
      objectValues(architecture.architecture?.descendant_owner_map)
        .filter((entry) => workStartCoverage.has(entry.work_item_id))
        .map((entry) => entry.owner_repo),
    );
    if (!sameStringSet([...architectureOwners], workStart.landing_unit?.owner_repos ?? [])) {
      errors.push("work-start owner repos differ from its architecture owner map");
    }
    return architecture;
  };

  if (artifact.artifact_type === "delivery_art_work_start_record") {
    resolveArchitecture(artifact);
  }

  if (artifact.artifact_type === "delivery_art_readiness_receipt") {
    const subject = artifact.subject ?? {};
    const subjectCandidates = artifacts.filter((candidate) =>
      candidate !== artifact &&
      candidate.artifact_type === subject.artifact_type &&
      resolvedArtifactIdentifier(candidate) === subject.artifact_id &&
      receiptSubjectDigest(candidate, subject.digest_kind) === subject.digest);
    if (subjectCandidates.length === 0) {
      errors.push("readiness receipt subject does not resolve to its declared artifact and digest");
    } else if (subjectCandidates.length > 1) {
      errors.push("readiness receipt subject resolves ambiguously");
    } else {
      const subjectArtifact = subjectCandidates[0];
      if (subjectArtifact.delivery_id !== artifact.delivery_id) {
        errors.push("readiness receipt and subject delivery ids differ");
      }
      if (!sameStringSet(
        subjectArtifact.covered_work_item_ids,
        artifact.covered_work_item_ids,
      )) {
        errors.push("readiness receipt coverage differs from its subject");
      }
      const level = artifact.readiness?.level;
      const expected = {
        "architecture-ready": [
          "delivery_art_architecture_packet",
          subjectArtifact.decision?.status,
          "architecture-ready",
        ],
        "implementation-ready": [
          "delivery_art_work_start_record",
          subjectArtifact.readiness?.level,
          "implementation-ready",
        ],
        "merge-ready": [
          "art_review_packet",
          [subjectArtifact.status, subjectArtifact.readiness?.level],
          ["merge-ready", "merge-ready"],
        ],
        "operating-ready": [
          "art_review_packet",
          [subjectArtifact.status, subjectArtifact.readiness?.level],
          ["finalized", "operating-ready"],
        ],
      }[level];
      if (expected) {
        const [expectedType, actualState, expectedState] = expected;
        if (subjectArtifact.artifact_type !== expectedType) {
          errors.push("readiness receipt level resolves the wrong artifact type");
        }
        if (
          artifact.readiness?.outcome === "ready" &&
          !sameCanonicalValue(actualState, expectedState)
        ) {
          errors.push("ready receipt subject has not reached its declared readiness level");
        }
      }
      const subjectStateTime = level === "architecture-ready"
        ? subjectArtifact.decision?.decided_at
        : subjectArtifact.readiness?.evaluated_at;
      requireTimeOrder(
        errors,
        "readiness receipt subject decision",
        subjectStateTime,
        "readiness receipt evaluation",
        artifact.readiness?.evaluated_at,
      );
      if (subject.digest_kind === "artifact-content") {
        if (subjectArtifact.custody?.state !== "durable") {
          errors.push("artifact-content receipt subject must have durable custody");
        }
        requireTimeOrder(
          errors,
          "readiness receipt subject custody.persisted_at",
          subjectArtifact.custody?.persisted_at,
          "readiness receipt evaluation",
          artifact.readiness?.evaluated_at,
        );
      } else if (
        level === "operating-ready" &&
        subjectArtifact.readiness?.evaluated_at !== artifact.readiness?.evaluated_at
      ) {
        errors.push("operating-readiness receipt time must match its Review Packet subject");
      }
    }
  }

  if (artifact.artifact_type === "art_review_packet") {
    const workStart = assertResolvedReference(
      errors,
      byRef,
      artifact.work_start?.artifact_ref,
      artifact.work_start?.artifact_digest,
      "Review Packet work-start record",
      "delivery_art_work_start_record",
    );
    if (workStart) {
      if (workStart.delivery_id !== artifact.delivery_id) {
        errors.push("Review Packet and work-start delivery ids differ");
      }
      if (!sameStringSet(workStart.covered_work_item_ids, artifact.covered_work_item_ids)) {
        errors.push("Review Packet coverage differs from its work-start record");
      }
      if (workStart.scope_fingerprint !== artifact.work_start.scope_fingerprint) {
        errors.push("Review Packet scope fingerprint differs from its work-start record");
      }
      if (workStart.readiness?.level !== "implementation-ready") {
        errors.push("Review Packet work-start record is not implementation-ready");
      }
      requireTimeOrder(
        errors,
        "work-start readiness.evaluated_at",
        workStart.readiness?.evaluated_at,
        "Review Packet created_at",
        artifact.created_at,
      );
      requireTimeOrder(
        errors,
        "work-start custody.persisted_at",
        workStart.custody?.persisted_at,
        "Review Packet created_at",
        artifact.created_at,
      );
      if (workStart.landing_unit?.decision !== artifact.landing_unit?.decision) {
        errors.push("Review Packet Landing Unit decision differs from work-start");
      }
      const planned = new Map(
        (workStart.landing_unit?.branch_plan ?? []).map((entry) => [entry.repo, entry]),
      );
      const actual = new Map(
        (artifact.landing_unit?.repos ?? []).map((entry) => [entry.repo_name, entry]),
      );
      if (!sameStringSet([...planned.keys()], [...actual.keys()])) {
        errors.push("Review Packet repos differ from work-start owner repos");
      }
      for (const [repoName, plan] of planned) {
        const repo = actual.get(repoName);
        if (repo && (repo.branch !== plan.branch || repo.base_ref !== plan.base_ref || repo.base_commit !== plan.base_commit)) {
          errors.push(`Review Packet source plan differs for ${repoName}`);
        }
      }

      const architecture = resolveArchitecture(workStart);
      if (architecture?.conformance_plan?.required === true) {
        const packetItems = normalizedStringSet(artifact.covered_work_item_ids);
        const matchingLandingUnits = objectValues(
          architecture.architecture?.landing_units,
        ).filter((unit) =>
          sameStringSet(
            stringValues(unit.covered_work_item_ids),
            [...packetItems],
          ));
        const evidenceOwnerLandingUnitId = matchingLandingUnits.length === 1
          ? matchingLandingUnits[0].id
          : null;
        const packetRank = READINESS_RANK.get(
          reviewPacketEvidenceTargetReadiness(artifact),
        ) ?? 0;
        const cases = new Map(
          objectValues(architecture.conformance_plan.cases)
            .map((entry) => [entry.id, entry]),
        );
        const applicableCases = new Map(
          [...cases].filter(([, entry]) => {
            const inReadinessPhase =
              (READINESS_RANK.get(entry.target_readiness) ?? 99) <= packetRank;
            if ([5, 6].includes(architecture.schema_version)) {
              return evidenceOwnerLandingUnitId !== null &&
                entry.evidence_owner_landing_unit_id ===
                  evidenceOwnerLandingUnitId &&
                inReadinessPhase;
            }
            return stringValues(entry.applies_to_work_item_ids)
              .some((workItemId) => packetItems.has(workItemId)) &&
              inReadinessPhase;
          }),
        );
        if (
          [5, 6].includes(architecture.schema_version) &&
          evidenceOwnerLandingUnitId === null
        ) {
          errors.push(
            "Review Packet coverage must resolve one exact architecture v5 evidence-owner Landing Unit",
          );
        }
        const caseResults = new Map();
        for (const result of evidenceResults(artifact)) {
          for (const caseId of stringValues(result.conformance_case_ids)) {
            const results = caseResults.get(caseId) ?? [];
            results.push(result);
            caseResults.set(caseId, results);
          }
        }
        const unknownCases = setDifference(
          new Set(caseResults.keys()),
          new Set(cases.keys()),
        );
        if (unknownCases.size > 0) {
          errors.push(`Review Packet evidence references unknown conformance cases: ${[...unknownCases].sort().join(", ")}`);
        }
        const prematureCases = setDifference(
          new Set(caseResults.keys()),
          new Set(applicableCases.keys()),
        );
        if (prematureCases.size > 0) {
          errors.push(`Review Packet evidence references out-of-scope conformance cases: ${[...prematureCases].sort().join(", ")}`);
        }
        const missingCases = setDifference(
          new Set(applicableCases.keys()),
          new Set(caseResults.keys()),
        );
        if (missingCases.size > 0) {
          errors.push(`Review Packet is missing applicable conformance cases: ${[...missingCases].sort().join(", ")}`);
        }
        for (const [caseId, results] of caseResults) {
          const planned = applicableCases.get(caseId);
          if (!planned) {
            continue;
          }
          for (const result of results) {
            if (result.result !== "pass") {
              errors.push(`conformance case ${caseId} must pass`);
            }
            if (result.fidelity !== planned.fidelity) {
              errors.push(`conformance case ${caseId} must use ${planned.fidelity} fidelity`);
            }
          }
        }
      }
    }

    if (
      ["draft", "finalized"].includes(artifact.status) &&
      SOURCE_BACKED_DECISIONS.has(artifact.landing_unit?.decision) &&
      artifact.custody?.supersedes
    ) {
      const predecessor = assertResolvedReference(
        errors,
        byRef,
        artifact.custody.supersedes.uri,
        artifact.custody.supersedes.digest,
        "Review Packet successor predecessor",
        "art_review_packet",
      );
      if (predecessor) {
        errors.push(...reviewPacketSuccessorContinuityErrors(artifact, predecessor));
      }
    }

    for (const receiptRef of artifact.readiness?.receipt_refs ?? []) {
      const receipt = assertResolvedReference(
        errors,
        byRef,
        receiptRef.uri,
        receiptRef.digest,
        "Review Packet readiness receipt",
        "delivery_art_readiness_receipt",
      );
      if (receipt) {
        if (receipt.delivery_id !== artifact.delivery_id) {
          errors.push("readiness receipt and Review Packet delivery ids differ");
        }
        if (!sameStringSet(receipt.covered_work_item_ids, artifact.covered_work_item_ids)) {
          errors.push("readiness receipt coverage differs from Review Packet");
        }
        if (receipt.subject?.artifact_id !== artifact.packet_id) {
          errors.push("readiness receipt subject does not match Review Packet id");
        }
        if (receipt.subject?.digest_kind !== "readiness-subject") {
          errors.push("finalized Review Packet requires a readiness-subject receipt");
        }
        if (receipt.subject?.digest !== artifact.readiness?.subject_digest) {
          errors.push("readiness receipt subject digest does not match Review Packet");
        }
        if (receipt.readiness?.level !== artifact.readiness?.level) {
          errors.push("readiness receipt level does not match Review Packet");
        }
        if (
          receipt.readiness?.outcome !== "ready" ||
          receipt.readiness?.mutation_allowed !== true
        ) {
          errors.push("readiness receipt does not permit finalization");
        }
        if (receipt.readiness?.evaluated_at !== artifact.readiness?.evaluated_at) {
          errors.push("readiness receipt evaluation time does not match Review Packet");
        }
        requireTimeOrder(
          errors,
          "readiness receipt custody.persisted_at",
          receipt.custody?.persisted_at,
          "Review Packet finalized_at",
          artifact.finalized_at,
        );
        requireTimeOrder(
          errors,
          "readiness receipt custody.persisted_at",
          receipt.custody?.persisted_at,
          "Review Packet custody.persisted_at",
          artifact.custody?.persisted_at,
        );
      }
    }
  }
  return errors;
}

function reviewPacketSuccessorContinuityErrors(successor, predecessor) {
  const errors = [];
  for (const field of [
    "packet_id",
    "delivery_id",
    "covered_work_item_ids",
    "created_at",
    "operator",
    "work_start",
  ]) {
    if (canonicalStringify(successor[field]) !== canonicalStringify(predecessor[field])) {
      errors.push(`successor Review Packet changed merge-ready ${field}`);
    }
  }
  if (predecessor.status !== "merge-ready") {
    errors.push("Review Packet successor predecessor must be merge-ready");
  }
  for (const field of ["decision", "rollback_boundary"]) {
    if (!sameCanonicalValue(successor.landing_unit?.[field], predecessor.landing_unit?.[field])) {
      errors.push(`successor Review Packet changed merge-ready landing_unit.${field}`);
    }
  }
  const expectedKind = predecessor.landing_unit?.evidence_kind === "open_pr"
    ? "merged_pr"
    : predecessor.landing_unit?.evidence_kind === "approved_direct_land"
      ? "approved_direct_land"
      : null;
  if (successor.landing_unit?.evidence_kind !== expectedKind) {
    errors.push("successor Review Packet evidence kind does not advance its predecessor");
  }

  const predecessorRepos = new Map(
    objectValues(predecessor.landing_unit?.repos)
      .map((repo) => [repo.repo_name, repo]),
  );
  const successorRepos = new Map(
    objectValues(successor.landing_unit?.repos)
      .map((repo) => [repo.repo_name, repo]),
  );
  if (!sameStringSet([...predecessorRepos.keys()], [...successorRepos.keys()])) {
    errors.push("successor Review Packet repos differ from its merge-ready predecessor");
  }
  const stableRepoFields = [
    "branch",
    "base_ref",
    "base_commit",
    "head_commit",
    "pr_url",
    "changed_files",
    "change_record_refs",
  ];
  for (const [repoName, predecessorRepo] of predecessorRepos) {
    const successorRepo = successorRepos.get(repoName);
    if (!successorRepo) {
      continue;
    }
    for (const field of stableRepoFields) {
      if (!sameCanonicalValue(successorRepo[field], predecessorRepo[field])) {
        errors.push(`successor Review Packet changed merge-ready ${repoName}.${field}`);
      }
    }
  }

  for (const section of EVIDENCE_SECTIONS) {
    const successorEntries = new Set(
      objectValues(successor.evidence?.[section]).map(canonicalStringify),
    );
    for (const predecessorEntry of objectValues(predecessor.evidence?.[section])) {
      if (!successorEntries.has(canonicalStringify(predecessorEntry))) {
        errors.push(
          `successor Review Packet did not preserve merge-ready evidence ${predecessorEntry.id}`,
        );
      }
    }
  }

  const successorMappings = new Map(
    objectValues(successor.evidence?.acceptance_mapping)
      .map((mapping) => [mapping.work_item_id, mapping]),
  );
  for (const predecessorMapping of objectValues(predecessor.evidence?.acceptance_mapping)) {
    const successorMapping = successorMappings.get(predecessorMapping.work_item_id);
    if (!successorMapping) {
      errors.push(
        `successor Review Packet did not preserve merge-ready acceptance mapping for ${predecessorMapping.work_item_id}`,
      );
      continue;
    }
    const preservedEvidence = stringValues(predecessorMapping.evidence_ids)
      .every((evidenceId) => stringValues(successorMapping.evidence_ids).includes(evidenceId));
    if (
      successorMapping.acceptance_ref !== predecessorMapping.acceptance_ref ||
      successorMapping.summary !== predecessorMapping.summary ||
      !preservedEvidence
    ) {
      errors.push(
        `successor Review Packet changed merge-ready acceptance evidence for ${predecessorMapping.work_item_id}`,
      );
    }
  }

  if (
    predecessor.rollback !== null &&
    predecessor.rollback !== undefined &&
    !sameCanonicalValue(successor.rollback, predecessor.rollback)
  ) {
    errors.push("successor Review Packet changed merge-ready rollback evidence");
  }
  const successorExceptions = new Set(
    objectValues(successor.exceptions).map(canonicalStringify),
  );
  for (const predecessorException of objectValues(predecessor.exceptions)) {
    if (!successorExceptions.has(canonicalStringify(predecessorException))) {
      errors.push(
        `successor Review Packet did not preserve merge-ready exception ${predecessorException.id}`,
      );
    }
  }
  return errors;
}

export function assertValidDeliveryArtArtifact(artifact, dependencies = []) {
  const validation = validateDeliveryArtArtifact(artifact);
  const referenceErrors = validation.valid
    ? validateDeliveryArtReferences(artifact, dependencies)
    : [];
  const errors = [...validation.errors, ...referenceErrors];
  if (errors.length > 0) {
    const error = new Error(errors.join("; "));
    error.code = "delivery_art_artifact_invalid";
    error.validation = { ...validation, errors, valid: false };
    throw error;
  }
  return { ...validation, errors: [], valid: true };
}

export function deliveryArtContractManifest() {
  return clone(MANIFEST);
}
