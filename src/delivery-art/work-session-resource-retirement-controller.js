import {
  completeDeliveryArtWorkSessionCleanup,
  createDeliveryArtWorkSessionCleanupReceipt,
  createDeliveryArtWorkSessionResourceManifest,
  prepareDeliveryArtWorkSessionCleanup,
  recordDeliveryArtWorkSessionResourceOutcome,
  startDeliveryArtWorkSessionCleanup,
} from "./work-session-resource-retirement.js";
import { artifactContentDigest } from "./contracts.js";
import { canonicalDigest } from "./canonical-json.js";
import { bindPublishedBranch } from "./source-retirement.js";

const finished = resource => ["removed", "retained"].includes(resource.outcome);

// The previous error handler could advance the live copy once after archiving
// the exact terminal manifest. Accept only that specific bookkeeping change.
function agreesWithArchive(active, archived) {
  if (active.cleanup.state === "complete") return canonicalDigest(active) === canonicalDigest(archived);
  return active.generation === archived.generation + 1 &&
    active.cleanup.state === "running" && Boolean(active.cleanup.last_error) &&
    canonicalDigest({
      ...active, generation: archived.generation, updated_at: archived.updated_at,
      cleanup: { ...active.cleanup, state: "complete", last_error: null },
    }) === canonicalDigest(archived);
}

function assertAdapter(adapter, methods, name) {
  for (const method of methods) {
    if (typeof adapter?.[method] !== "function") {
      throw new Error(`${name}.${method} is required`);
    }
  }
}

export function createDeliveryArtWorkSessionResourceRetirementController({
  clock = () => new Date(),
  sourceAdapter,
  store,
} = {}) {
  assertAdapter(sourceAdapter, [
    "ensureOwnedWorktree",
    "inspectResourceOwnership",
    "planResourceRetirement",
    "prepareResourceRetirementExecution",
    "resolveWorktree",
    "retireResource",
  ], "sourceAdapter");
  assertAdapter(store, [
    "inspectManagedResource",
    "readArtifact",
    "readBySessionId",
    "readCleanupManifestBySessionId",
    "readCleanupReceiptByAlias",
    "readCleanupReceiptBySessionId",
    "readResourceManifest",
    "removeSession",
    "retireManagedResource",
    "writeCleanupManifest",
    "writeCleanupReceipt",
    "writeResourceManifest",
    "writeSession",
  ], "store");

  function protectedEvidenceRefs(session) {
    const refs = session.covered_work_item_ids.map((workItemId) =>
      `openproject://work_packages/${workItemId.slice("work-item-".length)}`);
    const architecture = session.architecture.artifact_file
      ? store.readArtifact(session, session.architecture.artifact_file)
      : null;
    const reviewPacket = store.readArtifact(
      session,
      session.artifacts.review_packet_file,
    );
    for (const value of [
      architecture?.custody?.uri,
      reviewPacket?.custody?.uri,
      reviewPacket?.source_snapshot?.repos?.[0]?.revision
        ? `git://${session.owner_repo}/commit/${reviewPacket.source_snapshot.repos[0].revision}`
        : null,
    ]) {
      if (value) {
        refs.push(value);
      }
    }
    return refs;
  }

  function updateSessionState(session, state) {
    const updated = {
      ...session,
      state,
      updated_at: clock().toISOString(),
    };
    store.writeSession(updated);
    return updated;
  }

  function sourceBindingError(session, pullRequest) {
    const reviewPacket = store.readArtifact(
      session,
      session.artifacts.review_packet_file,
    );
    const source = reviewPacket?.landing_unit?.repos?.find(
      (entry) => entry.repo_name === session.owner_repo,
    );
    const expectedDigest = reviewPacket
      ? artifactContentDigest(reviewPacket)
      : null;
    if (
      reviewPacket?.status !== "finalized" ||
      reviewPacket?.custody?.state !== "durable" ||
      reviewPacket?.custody?.backend !== "wgcf-artifact-registry" ||
      reviewPacket?.landing_unit?.evidence_kind !== "merged_pr" ||
      !source
    ) {
      return "resource retirement requires one durable finalized merged-PR Review Packet";
    }
    if (
      reviewPacket.integrity?.content_digest !== expectedDigest ||
      reviewPacket.custody.uri !==
        `wgcf://artifacts/delivery-art/sha256/${expectedDigest.slice("sha256:".length)}`
    ) {
      return "finalized Review Packet integrity or WGCF custody binding is invalid";
    }
    if (
      reviewPacket.delivery_id !== session.delivery_id ||
      reviewPacket.operator?.id !== session.operator.id ||
      reviewPacket.landing_unit?.decision !== session.landing_unit.decision ||
      reviewPacket.landing_unit?.rollback_boundary !==
        session.landing_unit.rollback_boundary ||
      source.branch !== session.landing_unit.branch ||
      source.base_ref !== session.landing_unit.base_ref ||
      reviewPacket.covered_work_item_ids?.length !==
        session.covered_work_item_ids.length ||
      !session.covered_work_item_ids.every((workItemId) =>
        reviewPacket.covered_work_item_ids.includes(workItemId))
    ) {
      return "finalized Review Packet does not match the work-session authority boundary";
    }
    for (const [packetField, liveField] of [
      ["pr_url", "url"],
      ["head_commit", "head_commit"],
      ["merge_commit", "merge_commit"],
    ]) {
      if (
        !source[packetField] ||
        source[packetField] !== pullRequest?.[liveField]
      ) {
        return [
          `current pull-request ${packetField} does not match the finalized Review Packet`,
          `(current=${pullRequest?.[liveField] ?? "missing"}, expected=${source[packetField] ?? "missing"})`,
        ].join(" ");
      }
    }
    if (pullRequest?.state !== "merged") {
      return "current pull request is not merged";
    }
    return null;
  }

  function blockRetirement(manifest, message) {
    return manifest.resources.map(resource => {
      if (finished(resource)) return resource;
      if (resource.ownership_provenance !== "session-created" ||
          resource.retention_class !== "retire-on-terminal-close") {
        return { ...resource, outcome: "retained", last_error: null };
      }
      return { ...resource, outcome: "blocked", last_error: message };
    });
  }

  async function ensureTrackedWorktree(session) {
    let repoRoot = await sourceAdapter.resolveWorktree(session);
    let ownership = null;
    if (!repoRoot) {
      ownership = await sourceAdapter.ensureOwnedWorktree(session);
      repoRoot = ownership.path;
    }
    if (!store.readResourceManifest(session)) {
      ownership ??= await sourceAdapter.inspectResourceOwnership(session);
      store.writeResourceManifest(
        session,
        createDeliveryArtWorkSessionResourceManifest({
          clock,
          resources: ownership.resources,
          session,
        }),
      );
    }
    return repoRoot;
  }

  async function ensureManifest(session) {
    const existing = store.readResourceManifest(session);
    if (existing) {
      return existing;
    }
    const ownership = await sourceAdapter.inspectResourceOwnership(session);
    const manifest = createDeliveryArtWorkSessionResourceManifest({
      clock,
      resources: ownership.resources,
      session,
    });
    store.writeResourceManifest(session, manifest);
    return manifest;
  }

  function recordPublication(session, publication) {
    const manifest = store.readResourceManifest(session);
    if (!manifest || manifest.cleanup.close_intent) return;
    const resources = bindPublishedBranch(manifest.resources, session, publication);
    if (resources.some((resource, index) => resource !== manifest.resources[index])) {
      store.writeResourceManifest(session, {
        ...manifest, resources, generation: manifest.generation + 1, updated_at: clock().toISOString(),
      });
    }
  }

  function finish(session, manifest, receipt) {
    const closed = { receipt, session: { ...session, state: "closed" }, state: "closed" };
    let removing = false;
    try {
      store.writeCleanupManifest(session, manifest, receipt);
      closed.receipt = store.writeCleanupReceipt(session, receipt);
      removing = true;
      store.removeSession(session);
      return closed;
    } catch (error) {
      // Failure to acknowledge the final removal must never recreate a session.
      if (removing && !store.readBySessionId(session.session_id)) return closed;
      // Only the session is blocked. Changing the completed manifest would
      // invalidate the immutable receipt and cause deletion to be replanned.
      return {
        state: "cleanup-blocked", session: updateSessionState(session, "cleanup-blocked"),
        manifest, error: error.message,
      };
    }
  }

  function finalize(session, manifest) {
    return finish(session, manifest, createDeliveryArtWorkSessionCleanupReceipt({
      clock, closedBy: session.operator.id, manifest, protectedEvidenceRefs: protectedEvidenceRefs(session),
    }));
  }

  function persistProgress(session, manifest) {
    try {
      store.writeResourceManifest(session, manifest);
      return null;
    } catch (error) {
      // Storage may have failed before or after rename. Report the durable
      // version, never the generation we only tried to write.
      return { state: "cleanup-blocked", session: updateSessionState(session, "cleanup-blocked"),
        manifest: store.readResourceManifest(session), error: error.message };
    }
  }

  async function retire({ pullRequest, session }) {
    const existingReceipt = store.readCleanupReceiptBySessionId(session.session_id);
    const archived = store.readCleanupManifestBySessionId(session.session_id);
    const active = store.readResourceManifest(session);
    if ((existingReceipt && !archived && !active) ||
        (archived && (archived.cleanup.state !== "complete" || (active && !agreesWithArchive(active, archived))))) {
      return { state: "cleanup-blocked", session: updateSessionState(session, "cleanup-blocked"),
        manifest: active, error: "Retained cleanup evidence conflicts with the active session." };
    }
    if (existingReceipt) return finish(session, archived ?? active, existingReceipt);

    let manifest = archived ?? active ?? await ensureManifest(session);
    const bindingError = sourceBindingError(session, pullRequest);
    if (manifest.cleanup.state === "complete") {
      if (bindingError) return {
        state: "cleanup-blocked", session: updateSessionState(session, "cleanup-blocked"),
        manifest, error: bindingError,
      };
      return finalize(session, manifest);
    }
    let executionError = null;
    if (!bindingError) {
      try {
        await sourceAdapter.prepareResourceRetirementExecution(session);
      } catch (error) {
        executionError = `resource retirement execution handoff failed: ${error.message}`;
      }
    }
    let resources = bindingError || executionError
      ? blockRetirement(manifest, bindingError ?? executionError)
      : await sourceAdapter.planResourceRetirement({
          manifest,
          pullRequest,
          session,
        });
    const planned = new Map(resources.map(resource => [resource.resource_id, resource]));
    resources = manifest.resources.map(previous => {
      if (finished(previous)) return previous;
      const resource = planned.get(previous.resource_id);
      if (!resource) throw new Error("Missing work-session resource in retirement plan.");
      return !bindingError && !executionError && resource.resource_type === "managed-session-state"
        ? store.inspectManagedResource(session, resource)
        : resource;
    });
    manifest = prepareDeliveryArtWorkSessionCleanup({ clock, manifest, resources });
    const planError = persistProgress(session, manifest);
    if (planError) return planError;
    if (bindingError || executionError || manifest.cleanup.state === "blocked") {
      return {
        manifest,
        session: updateSessionState(session, "cleanup-blocked"),
        state: "cleanup-blocked",
      };
    }

    manifest = startDeliveryArtWorkSessionCleanup(manifest, { clock });
    const startError = persistProgress(session, manifest);
    if (startError) return startError;
    const runningSession = updateSessionState(session, "cleanup-running");
    const order = new Map([
      ["git-worktree", 1],
      ["git-local-branch", 2],
      ["git-remote-branch", 3],
      ["managed-session-state", 4],
    ]);
    const eligible = manifest.resources
      .filter((resource) => resource.outcome === "eligible")
      .sort((left, right) =>
        (order.get(left.resource_type) ?? 99) -
        (order.get(right.resource_type) ?? 99));
    for (const resource of eligible) {
      try {
        if (resource.resource_type === "managed-session-state") {
          store.retireManagedResource(session, resource);
        } else {
          await sourceAdapter.retireResource({ pullRequest, resource, session });
        }
      } catch (error) {
        manifest = recordDeliveryArtWorkSessionResourceOutcome({
          clock,
          error: error.message,
          manifest,
          outcome: "blocked",
          resourceId: resource.resource_id,
        });
        const failed = persistProgress(runningSession, manifest);
        if (failed) return failed;
        return {
          manifest,
          session: updateSessionState(runningSession, "cleanup-blocked"),
          state: "cleanup-blocked",
        };
      }
      manifest = recordDeliveryArtWorkSessionResourceOutcome({
        clock, manifest, outcome: "removed", resourceId: resource.resource_id,
      });
      const failed = persistProgress(runningSession, manifest);
      if (failed) return failed;
    }

    manifest = completeDeliveryArtWorkSessionCleanup(manifest, { clock });
    const failed = persistProgress(runningSession, manifest);
    if (failed) return failed;
    return finalize(runningSession, manifest);
  }

  return {
    ensureTrackedWorktree,
    recordPublication,
    readManifest: (session) => store.readResourceManifest(session),
    readReceiptByAlias: (alias) => store.readCleanupReceiptByAlias(alias),
    readReceiptBySessionId: (sessionId) =>
      store.readCleanupReceiptBySessionId(sessionId),
    retire,
  };
}
