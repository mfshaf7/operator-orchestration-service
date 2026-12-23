import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { HttpError } from "../src/errors.js";
import { createPrototypeDeliveryApplicationService } from
  "../src/delivery-ingress/prototype-application-service.js";
import {
  prototypeDeliveryApplicationId,
  prototypeDeliveryIngressEnvelope,
  prototypeReadinessProjection,
} from "../src/delivery-ingress/prototype-application-model.js";
import { prototypeDeliveryTargetMarker } from
  "../src/delivery-ingress/prototype-adapter.js";

const NOW = "2026-08-25T06:00:00.000Z";

function prototypePacket() {
  const content = {
    intent: "governed-delivery",
    target: "workspace-delivery-art",
    source: {
      kind: "prototype",
      prototype_id: "sample-prototype",
      record_ref: "record://prototypes/sample-prototype",
      record_version: "1".repeat(40),
      lifecycle: "baseline-approved",
      owner: "Workspace Owner",
      repository: "workspace-prototype-studio",
      revision: {
        ref: "refs/heads/main",
        base_commit: "2".repeat(40),
        head_commit: "1".repeat(40),
        tree: "3".repeat(40),
      },
    },
    baseline: {
      record_ref: "record://design-baselines/sample-prototype-v1",
      baseline_id: "sample-prototype-v1",
      schema_version: 1,
      version: "sample-prototype-v1@sha256:baseline",
      record_digest: `sha256:${"4".repeat(64)}`,
    },
    work: {
      title: "Sample prototype continuation",
      objective: "Continue the approved prototype as governed Delivery work.",
      included_scope: ["Preserve the approved operator workflow."],
      excluded_scope: ["Do not authorize production deployment."],
      remaining_work: ["Wire the durable backend adapter."],
    },
    posture: {
      visibility_tier: "operator-review",
      data_mode: "synthetic",
      mutation_boundary: "prototype-local",
    },
    custody: {
      classification: "existing-repo",
      repository_mode: "existing",
      repository_gate_state: "resolved",
      owner: "workspace-prototype-studio",
      source_ref: "repo://workspace-prototype-studio@main",
      rationale: "The source already has durable repository custody.",
    },
    authorization: {
      decision: "approved",
      operator_id: "codex-local",
      decision_ref: "record://prototype-decisions/sample-delivery-handoff",
    },
    evidence_refs: ["record://evidence/sample-preview-proof"],
    rationale: "The approved baseline requires governed continuation.",
  };
  const packetDigest = canonicalDigest(content);
  const packetId = `sample-prototype-${packetDigest.slice("sha256:".length)}`;
  return {
    schema_version: 1,
    packet_id: packetId,
    packet_ref: `record://delivery-packets/${packetId}`,
    packet_digest: packetDigest,
    content,
  };
}

function applicationRequest() {
  return {
    schema_version: 1,
    packet: prototypePacket(),
    operator_decision: {
      decision: "apply",
      operator_id: "codex-local",
      decision_ref: "record://delivery-decisions/sample-apply",
    },
  };
}

function readiness({ outcome = "allow" } = {}) {
  const allow = outcome === "allow";
  const digest = `sha256:${"5".repeat(64)}`;
  const uri =
    `wgcf://receipts/prototype-ingress-readiness/` +
    `prototype-ingress-readiness-receipt-${"6".repeat(24)}-${digest.slice(7)}.json`;
  return {
    reference: { uri, digest },
    receipt: {
      receipt_id: `prototype-ingress-readiness-receipt:${"6".repeat(24)}`,
      decision: {
        outcome,
        target_application_allowed: allow,
        mutation_authority: "none",
        reason_codes: allow ? ["eligible"] : ["policy-profile-denied"],
        evaluated_at: NOW,
      },
    },
  };
}

function createHarness({ readinessOutcome = "allow" } = {}) {
  const state = {
    event: null,
    ingressCalls: 0,
    issueCalls: 0,
    readCalls: 0,
    target: null,
  };
  const adapter = {
    async inspect() {
      return state.target
        ? { ...state.target, appliedEvent: state.event }
        : null;
    },
    async recordEvent({ event }) {
      state.event = { activityId: 71, event };
      return state.event;
    },
    async inspectReceipt({ prototypeId, packetRef, receiptRef, targetRef }) {
      const event = state.event?.event;
      return event?.source.prototype_id === prototypeId &&
        event.source.packet_ref === packetRef &&
        event.receipt.receipt_ref === receiptRef &&
        (!targetRef || event.target.record_ref === targetRef)
        ? { ...state.target, appliedEvent: state.event }
        : null;
    },
  };
  const readinessClient = {
    async issue() {
      state.issueCalls += 1;
      return readiness({ outcome: readinessOutcome });
    },
    async read() {
      state.readCalls += 1;
      return readiness({ outcome: readinessOutcome });
    },
  };
  const deliveryIngressService = {
    async apply({ envelope, sourceContext }) {
      state.ingressCalls += 1;
      const targetExisted = Boolean(state.target);
      state.target ??= {
        marker: sourceContext.marker,
        target: { recordId: 901 },
      };
      return {
        adapterResult: {
          detailedTarget: {
            application_state: targetExisted ? "reused" : "created",
            owner_repo: "workspace-prototype-studio",
            record_id: 901,
            record_ref: "openproject://work_packages/901",
            record_version: 0,
          },
        },
        result: { ingress_id: envelope.ingress_id },
      };
    },
  };
  const service = createPrototypeDeliveryApplicationService({
    adapter,
    clock: () => new Date(NOW),
    deliveryIngressService,
    readinessClient,
  });
  return { adapter, deliveryIngressService, readinessClient, service, state };
}

test("Prototype Delivery readiness projection excludes client-internal metadata", () => {
  const input = readiness();
  input.reference.token = "6".repeat(24);

  assert.deepEqual(prototypeReadinessProjection(input).receipt_ref, {
    digest: input.reference.digest,
    uri: input.reference.uri,
  });
});

test("native ASCII-escaped Unicode packets apply and replay without changing ART hashing", async () => {
  for (const title of ["ASCII unchanged", "Résumé — 日本語", "😀 e\u0301", "control\tline\n\u007f"]) {
    const request = applicationRequest();
    request.packet.content.work.title = title;
    // Independent native Studio/WGCF wire rule, not the implementation under test.
    const expected = execFileSync("python3", ["-c", "import sys,json,hashlib;v=json.load(sys.stdin);print('sha256:'+hashlib.sha256(json.dumps(v,ensure_ascii=True,sort_keys=True,separators=(',',':')).encode()).hexdigest())"], { input: JSON.stringify(request.packet.content), encoding: "utf8" }).trim();
    const genericArtDigest = canonicalDigest(request.packet.content);
    request.packet.packet_digest = expected;
    request.packet.packet_id = `sample-prototype-${expected.slice(7)}`;
    request.packet.packet_ref = `record://delivery-packets/${request.packet.packet_id}`;
    const { service, state } = createHarness();
    const input = { callerId: "codex-local", correlationId: "unicode-packet", request };
    const applied = await service.apply(input);
    assert.equal((await service.apply(input)).receipt.receipt_ref, applied.receipt.receipt_ref);
    assert.equal(state.ingressCalls, 1);
    assert.equal(state.issueCalls, 1);
    assert.equal(canonicalDigest(request.packet.content), genericArtDigest);
    const changed = structuredClone(request); changed.packet.content.work.title += " tampered";
    await assert.rejects(service.apply({ ...input, request: changed }), e => e.code === "prototype_delivery_packet_identity_mismatch");
    if (expected !== genericArtDigest) {
      const wrong = structuredClone(request); wrong.packet.packet_digest = genericArtDigest;
      wrong.packet.packet_id = `sample-prototype-${genericArtDigest.slice(7)}`;
      wrong.packet.packet_ref = `record://delivery-packets/${wrong.packet.packet_id}`;
      await assert.rejects(service.apply({ ...input, request: wrong }), e => e.code === "prototype_delivery_packet_identity_mismatch");
    }
  }
});

test("Prototype Delivery application creates one target and replays from its trusted event", async () => {
  const { service, state } = createHarness();
  const request = applicationRequest();
  const created = await service.apply({
    callerId: "codex-local",
    correlationId: "correlation:create",
    request,
  });
  const replayed = await service.apply({
    callerId: "codex-local",
    correlationId: "correlation:replay",
    request,
  });

  assert.equal(created.resolution, "created");
  assert.equal(created.target.record_ref, "openproject://work_packages/901");
  assert.equal(created.target.record_version, 0);
  assert.equal(replayed.target.record_version, 0);
  assert.equal(created.receipt.custody.uri, "openproject://work_packages/901/activities/71");
  assert.equal(replayed.resolution, "reused");
  assert.equal(replayed.receipt.receipt_ref, created.receipt.receipt_ref);
  assert.equal(state.issueCalls, 1);
  assert.equal(state.readCalls, 0);
  assert.equal(state.ingressCalls, 1);
});

test("concurrent Prototype Delivery application requests serialize to one mutation", async () => {
  const { service, state } = createHarness();
  const request = applicationRequest();
  const [first, second] = await Promise.all([
    service.apply({
      callerId: "codex-local",
      correlationId: "correlation:concurrent-1",
      request,
    }),
    service.apply({
      callerId: "codex-local",
      correlationId: "correlation:concurrent-2",
      request,
    }),
  ]);
  assert.equal(first.receipt.receipt_ref, second.receipt.receipt_ref);
  assert.equal(state.issueCalls, 1);
  assert.equal(state.ingressCalls, 1);
});

test("Prototype Delivery application repairs a missing event from the target marker", async () => {
  const { service, state } = createHarness();
  const request = applicationRequest();
  const applicationId = prototypeDeliveryApplicationId(request.packet);
  const envelope = prototypeDeliveryIngressEnvelope({
    applicationId,
    operatorDecision: request.operator_decision,
    packet: request.packet,
  });
  state.target = {
    marker: prototypeDeliveryTargetMarker({
      envelope,
      operatorDecision: request.operator_decision,
      readiness: readiness(),
    }),
    target: { recordId: 901 },
  };

  const repaired = await service.apply({
    callerId: "codex-local",
    correlationId: "correlation:repair",
    request,
  });

  assert.equal(repaired.resolution, "reused");
  assert.equal(state.issueCalls, 0);
  assert.equal(state.readCalls, 1);
  assert.equal(state.ingressCalls, 1);
});

test("Prototype Delivery application denies mutation when WGCF denies readiness", async () => {
  const { service, state } = createHarness({ readinessOutcome: "deny" });
  await assert.rejects(
    () => service.apply({
      callerId: "codex-local",
      correlationId: "correlation:deny",
      request: applicationRequest(),
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "prototype_delivery_readiness_denied",
  );
  assert.equal(state.ingressCalls, 0);
  assert.equal(state.target, null);
});

test("Prototype Delivery application rejects caller and deterministic packet conflicts", async () => {
  const { service } = createHarness();
  await assert.rejects(
    () => service.apply({
      callerId: "other-caller",
      correlationId: "correlation:caller",
      request: applicationRequest(),
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "prototype_delivery_operator_binding_mismatch",
  );

  const invalid = applicationRequest();
  invalid.packet.packet_digest = `sha256:${"9".repeat(64)}`;
  await assert.rejects(
    () => service.apply({
      callerId: "codex-local",
      correlationId: "correlation:packet",
      request: invalid,
    }),
    (error) =>
      error instanceof HttpError &&
      error.code === "prototype_delivery_packet_identity_mismatch",
  );
});

test("Prototype Delivery application GET returns a backend-derived read projection", async () => {
  const { service } = createHarness();
  const request = applicationRequest();
  const created = await service.apply({
    callerId: "codex-local",
    correlationId: "correlation:create",
    request,
  });
  const read = await service.get({
    applicationId: created.application_id,
    callerId: "codex-local",
    correlationId: "correlation:read",
  });
  assert.equal(read.resolution, "read");
  assert.equal(read.receipt.receipt_ref, created.receipt.receipt_ref);
  const ownerRead = await service.readAcceptedReceipt({
    prototypeId: request.packet.content.source.prototype_id,
    packetRef: request.packet.packet_ref,
    receiptRef: created.receipt.receipt_ref,
    targetRef: created.target.record_ref,
  });
  assert.equal(ownerRead.receipt.content_digest, created.receipt.content_digest);
  await assert.rejects(
    service.readAcceptedReceipt({
      prototypeId: "another-prototype",
      packetRef: request.packet.packet_ref,
      receiptRef: created.receipt.receipt_ref,
      targetRef: created.target.record_ref,
    }),
    (error) => error.code === "prototype_delivery_receipt_not_found",
  );
});

test("Prototype submission validates the exact approved packet without a target, then refreshes readiness at acceptance",async()=>{
  const {service,state}=createHarness();
  const input={request:applicationRequest(),callerId:"codex-local"};
  const description=await service.describeHandoff(input);
  assert.equal(description.sourceId,"sample-prototype");
  assert.equal(state.issueCalls,1);
  assert.equal(state.ingressCalls,0);
  assert.equal(state.target,null);
  let accepts=0;
  const result=await service.apply({...input,beforeApply(){assert.equal(state.issueCalls,2);accepts++}});
  assert.equal(accepts,1);
  assert.equal(result.target.record_ref,"openproject://work_packages/901");
  await assert.rejects(service.describeHandoff(input),{code:"prototype_delivery_existing"});
});

test("Intake preserves the declined prototype and applies its resubmission only once", async (t) => {
  const { createIntakeReview } = await import("../src/delivery-ingress/intake-review.js");
  const { intakeRoutes } = await import("../src/delivery-ingress/intake-routes.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { service, state } = createHarness();
  const input = { callerId: "codex-local", request: applicationRequest() };
  const routes = intakeRoutes({ prototypeDeliveryApplicationService: service });
  const writes = () => state.ingressCalls;
  const root = mkdtempSync(tmpdir() + "/intake-prototype-");
  const queue = createIntakeReview({ root, routes });
  t.after(() => {
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sender = { callerId: input.callerId, actor: "operator:sender", correlationId: "submit" };
  const reviewer = { ...sender, actor: "operator:reviewer", correlationId: "review" };
  const first = await queue.submit("prototype", input, sender);
  const reason = "Deferred until the next quarter";
  await queue.decide({ id: first.id, action: "decline", reason }, reviewer);
  const next = await queue.submit("prototype", input, sender, first.id);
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
