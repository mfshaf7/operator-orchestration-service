import { createHash } from "node:crypto";
import { predatesHandoffCutover } from "./contracts.js";

import {
  buildCompletionSections,
  validateCompletionSections,
} from "../completion-evidence.js";

function sha256Json(value) {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function normalizeEvidenceBullets(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return "- NOT APPLICABLE: no evidence lines were supplied by the Review Packet.";
  }
  return lines
    .map((line) => {
      if (typeof line === "string") return line.trim();
      if (!line || typeof line !== "object") return "";
      const result = line.result === "not_applicable"
        ? "NOT APPLICABLE"
        : String(line.result ?? "CHECK").toUpperCase();
      const label = line.name || line.command || line.id || "Structured evidence";
      const detail = line.summary || line.not_applicable_reason || "Recorded by the Review Packet.";
      return `${result}: ${label}: ${detail}`;
    })
    .filter(Boolean)
    .map((line) => (line.startsWith("- ") ? line : `- ${line}`))
    .join("\n");
}

function normalizeChangedSurfaceBullets(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return "- `Review Packet`: no changed surfaces were supplied.";
  }
  return lines
    .map((line) => {
      if (typeof line === "string") return line.trim();
      if (!line || typeof line !== "object") return "";
      const location = [line.repo, line.path].filter(Boolean).join("/");
      return `\`${location || line.id || "Review Packet"}\`: ${line.summary || "covered by finalized Review Packet evidence."}`;
    })
    .filter(Boolean)
    .map((line) => {
      const body = line.replace(/^- /, "").trim();
      if (body.startsWith("`") || body.startsWith("[")) return `- ${body}`;
      const separatorIndex = body.indexOf(":");
      if (separatorIndex === -1) {
        return `- \`${body}\`: covered by finalized Review Packet evidence.`;
      }
      const surface = body.slice(0, separatorIndex).trim();
      const description = body.slice(separatorIndex + 1).trim();
      return `- \`${surface}\`: ${description}`;
    })
    .join("\n");
}

export function reviewPacketDigest(packet) {
  return packet.integrity?.content_digest ||
    packet.packet_digest ||
    `sha256:${sha256Json(packet)}`;
}

function completionMappingForWorkItem(packet, workItemId) {
  const mappings = Array.isArray(packet.evidence?.acceptance_mapping)
    ? packet.evidence.acceptance_mapping
    : Array.isArray(packet.completion_mapping)
      ? packet.completion_mapping
      : [];
  const mapping = mappings.find((entry) => entry?.work_item_id === workItemId);
  const summary = mapping?.summary ?? mapping?.evidence_summary;
  if (typeof summary === "string" && summary.trim()) return summary.trim();
  return `Finalized Review Packet ${packet.packet_id || "(unknown)"} covers ${workItemId}.`;
}

export function landingUnitSourceEvidence(packet) {
  const landingUnit = packet.landing_unit || {};
  const repos = Array.isArray(landingUnit.repos) ? landingUnit.repos : [];
  const prUrls = repos.map((repo) => repo.pr_url).filter(Boolean);
  const mergeCommits = repos.map((repo) => repo.merge_commit).filter(Boolean);
  return {
    mergeCommit: landingUnit.merge_commit || mergeCommits.join(", ") || "no merge commit recorded",
    mergeCommits,
    prUrl: landingUnit.pr_url || prUrls.join(", ") || "no PR URL recorded",
    prUrls,
    repoNames: repos.map((repo) => repo.repo_name).filter(Boolean),
  };
}

export async function readClosedWorkReview({ receipt, deliveryId, workItemId, resolveArtifact, packets = new Map() }) {
  const ref = `openproject://work_packages/${workItemId.slice("work-item-".length)}`;
  if (!receipt || receipt.delivery_id !== deliveryId || !receipt.protected_evidence_refs?.includes(ref)) {
    return { review: null, unavailable: false };
  }
  if (!resolveArtifact) return { review: null, unavailable: true };
  const references = receipt.protected_evidence_refs.filter(
    uri => /^wgcf:\/\/artifacts\/delivery-art\/sha256\/[a-f0-9]{64}$/.test(uri),
  );
  const resolved = await Promise.allSettled(references.map(uri => {
    const digest = `sha256:${uri.slice(-64)}`;
    if (!packets.has(uri)) packets.set(uri, resolveArtifact({ reference: { uri, digest } }));
    return packets.get(uri);
  }));
  const packet = resolved.map(result => result.status === "fulfilled" ? result.value.artifact : null)
    .find(candidate => candidate?.artifact_type === "art_review_packet" && candidate.status === "finalized" &&
      candidate.delivery_id === deliveryId && candidate.custody?.state === "durable" &&
      candidate.operator?.id === receipt.closed_by && candidate.covered_work_item_ids.includes(workItemId));
  if (!packet) {
    const records = resolved.map(result => result.status === "fulfilled" ? result.value : null);
    const review = records.find(record => record?.archivedReview)?.archivedReview;
    if (review && records.length === 2 && records.some(record => record?.archivedPlan === review.planUri) &&
        review.deliveryId === deliveryId && review.operatorId === receipt.closed_by &&
        review.workItemIds.includes(workItemId) && predatesHandoffCutover(receipt.finalized_at) &&
        Date.parse(review.persistedAt) <= Date.parse(receipt.finalized_at) &&
        ["complete", "complete-with-retained-resources"].includes(receipt.outcome)) {
      return { review: null, unavailable: false, archivedCount: 1 };
    }
    return { review: null, unavailable: records.some(record => !record?.artifact) };
  }
  return {
    review: {
      covered_work_item_ids: packet.covered_work_item_ids.filter(id =>
        receipt.protected_evidence_refs.includes(`openproject://work_packages/${id.slice("work-item-".length)}`)),
      pull_request_urls: reviewedPullRequestUrls(packet),
      verification_recorded: packet.readiness?.level === "operating-ready",
      passed_checks: [...new Set([
        ...(packet.evidence?.tests ?? []), ...(packet.evidence?.validations ?? []),
        ...(packet.evidence?.runtime_and_live ?? []), ...(packet.evidence?.security_and_trust ?? []),
      ].filter(entry => entry.result === "pass" && typeof entry.name === "string" && entry.name.trim())
        .map(entry => entry.name.trim()))],
    },
    unavailable: false,
  };
}

function reviewedPullRequestUrls(packet) {
  return packet.landing_unit?.evidence_kind === "merged_pr"
    ? [...new Set([...landingUnitSourceEvidence(packet).prUrls, packet.landing_unit.pr_url]
      .filter(url => typeof url === "string" && /^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/[1-9][0-9]*\/?$/i.test(url))
      .map(url => url.replace(/\/$/, "")))] : [];
}

export async function scanFinalizedDeliveryReviews({ deliveryId, listReferences, resolveArtifact, visit }) {
  const references = await listReferences({ recordId: Number(deliveryId.slice("delivery-".length)) });
  let unavailable = false;
  for (let index = 0; index < Math.min(references.length, 64); index += 4) {
    const batch = references.slice(index, index + 4);
    const results = await Promise.allSettled(batch.map(reference => resolveArtifact({ reference })));
    for (const [offset, result] of results.entries()) {
      if (result.status === "rejected") { unavailable = true; continue; }
      const { artifact } = result.value;
      const reference = batch[offset];
      if (artifact?.artifact_type === "art_review_packet" && artifact.status === "finalized" &&
          artifact.readiness?.level === "operating-ready" && artifact.delivery_id === deliveryId &&
          artifact.custody?.uri === reference.uri && artifact.integrity?.content_digest === reference.digest &&
          visit(artifact)) return { unavailable };
    }
  }
  return { unavailable: unavailable || references.length > 64 };
}

export async function readClosedWorkReviews({ receipts, packets = new Map(), ...options }) {
  if (receipts.length === 0) return { review: null, unavailable: false };
  if (receipts.length === 1) return readClosedWorkReview({ ...options, receipt: receipts[0], packets });
  const reviews = [];
  let archivedCount = 0;
  // One session at a time, sharing the bounded packet reads across related items.
  for (const receipt of receipts) {
    const result = await readClosedWorkReview({ ...options, receipt, packets }).catch(() => null);
    if (result?.review) reviews.push(result.review);
    archivedCount += result?.archivedCount ?? 0;
  }
  const unavailable = reviews.length + archivedCount !== receipts.length;
  const partial = unavailable || archivedCount > 0;
  const distinct = key => [...new Set(reviews.flatMap(review => review[key]))];
  return {
    unavailable,
    ...(archivedCount ? { archivedCount } : {}),
    review: reviews.length ? {
      covered_work_item_ids: distinct("covered_work_item_ids"),
      pull_request_urls: distinct("pull_request_urls"),
      verification_recorded: !partial && reviews.every(review => review.verification_recorded),
      passed_checks: partial ? [] : distinct("passed_checks"),
    } : null,
  };
}

export async function readCompletedChildReviewLinks({ context, deliveryId, store, resolveArtifact, listReferences }) {
  const children = (context.previously_completed_related_items ?? [])
    .filter(({ item, relation }) => relation === "completed_child" &&
      item?.parent_id === context.target_item.id && item.status === "done" &&
      Number.isSafeInteger(item.id) && item.id > 0 &&
      item.record_ref === `openproject://work_packages/${item.id}`);
  const packets = new Map();

  const links = new Map();
  const covered = new Set();
  const unavailable = new Set();
  const archived = new Set();
  function add(child, urls) {
    if (!urls.length) return;
    covered.add(child.id);
    archived.delete(child.id);
    unavailable.delete(child.id);
    for (const url of urls) {
      const items = links.get(url) ?? [];
      if (!items.some(item => item.id === child.id)) items.push({ id: child.id, subject: child.subject });
      links.set(url, items);
    }
  }
  // Limit concurrent registry reads, and reuse packets shared by several children.
  if (store && resolveArtifact) {
    for (let index = 0; index < children.length; index += 4) {
      const batch = children.slice(index, index + 4);
      const results = await Promise.allSettled(batch.map(async ({ item }) => {
        const workItemId = `work-item-${item.id}`;
        return readClosedWorkReviews({
          receipts: store.readCleanupReceiptsByAlias(workItemId, deliveryId), deliveryId, workItemId, resolveArtifact, packets,
        });
      }));
      for (const [offset, result] of results.entries()) {
        const child = batch[offset].item;
        if (result.status === "rejected") {
          unavailable.add(child.id);
          continue;
        }
        add(child, result.value.review?.pull_request_urls ?? []);
        if (!covered.has(child.id)) {
          if (result.value.unavailable) unavailable.add(child.id);
          else if (result.value.archivedCount) archived.add(child.id);
        }
      }
    }
  } else for (const { item } of children) unavailable.add(item.id);
  if (covered.size + archived.size < children.length && listReferences && resolveArtifact) {
    const result = await scanFinalizedDeliveryReviews({ deliveryId, listReferences, resolveArtifact, visit(packet) {
      for (const { item } of children) {
        if (!covered.has(item.id) && packet.covered_work_item_ids.includes(`work-item-${item.id}`)) {
          add(item, reviewedPullRequestUrls(packet));
        }
      }
      return covered.size + archived.size === children.length;
    } }).catch(() => ({ unavailable: true }));
    if (result.unavailable) for (const { item } of children) {
      if (!covered.has(item.id) && !archived.has(item.id)) unavailable.add(item.id);
    }
  }
  return {
    completed_child_count: children.length,
    matched_child_count: covered.size,
    unavailable_child_count: unavailable.size,
    ...(archived.size ? { archived_child_count: archived.size } : {}),
    links: Array.from(links, ([url, work_items]) => ({ url, work_items })),
  };
}

export function buildReviewPacketCompletionInput(packet, workItemId) {
  const digest = reviewPacketDigest(packet);
  const source = landingUnitSourceEvidence(packet);
  return {
    changed_surfaces: normalizeChangedSurfaceBullets(packet.evidence?.changed_surfaces),
    completion_note:
      `Finalized Review Packet ${packet.packet_id || "(unknown)"} digest ` +
      `${digest} binds ${source.prUrl} merge ${source.mergeCommit} to ${workItemId}.`,
    completion_summary: completionMappingForWorkItem(packet, workItemId),
    test_result_evidence: normalizeEvidenceBullets(
      packet.evidence?.tests ?? packet.evidence?.test_results,
    ),
    validation_evidence: normalizeEvidenceBullets(packet.evidence?.validations),
  };
}

export function buildReviewPacketParentCloseInput(packet, parent, childIds) {
  const digest = reviewPacketDigest(packet);
  const source = landingUnitSourceEvidence(packet);
  const recordId = String(parent?.record_ref ?? "").match(/work_packages\/(\d+)$/)?.[1];
  const parentId = parent?.work_item_id ??
    (Number.isInteger(parent?.id) ? `work-item-${parent.id}` : null) ??
    (recordId ? `work-item-${recordId}` : "work-item-unknown");
  const childList = childIds.join(", ");
  return {
    changed_surfaces: normalizeChangedSurfaceBullets(packet.evidence?.changed_surfaces),
    completion_note:
      `Finalized Review Packet ${packet.packet_id || "(unknown)"} digest ` +
      `${digest} binds ${source.prUrl} merge ${source.mergeCommit} to parent ${parentId}.`,
    completion_summary:
      `Closed parent ${parentId} after covered child scope completed through the ` +
      `same finalized Review Packet: ${childList}.`,
    stale_open_justification:
      `All open child scope known to the landing unit under ${parentId} is covered ` +
      `by finalized Review Packet ${packet.packet_id || "(unknown)"} digest ${digest}. ` +
      `Covered children: ${childList}.`,
    test_result_evidence: normalizeEvidenceBullets(
      packet.evidence?.tests ?? packet.evidence?.test_results,
    ),
    validation_evidence: normalizeEvidenceBullets(packet.evidence?.validations),
  };
}

export function generatedPayloadPreflightEntry({ input, target, type }) {
  const sections = buildCompletionSections({
    changedSurfaces: input.changed_surfaces,
    completionSummary: input.completion_summary,
    residualFollowUp: input.residual_follow_up ?? null,
    testResultArtifact: input.test_result_artifact ?? null,
    testResultEvidence: input.test_result_evidence,
    validationEvidence: input.validation_evidence,
  });
  const result = validateCompletionSections(sections);
  return {
    issue_count: result.issues.length,
    issues: result.issues,
    target,
    type,
    valid: result.formattingValid,
  };
}

export function preflightReviewPacketCompletionPayloads(packet) {
  const results = (packet.covered_work_item_ids ?? []).map((workItemId) =>
    generatedPayloadPreflightEntry({
      input: buildReviewPacketCompletionInput(packet, workItemId),
      target: workItemId,
      type: "work-item.complete",
    }));
  return {
    checked_count: results.length,
    invalid_count: results.filter((entry) => !entry.valid).length,
    issues: results.flatMap((entry) =>
      entry.issues.map((issue) => `${entry.type} ${entry.target}: ${issue}`)),
    results,
    valid: results.every((entry) => entry.valid),
  };
}
