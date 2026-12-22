import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { loadConfig } from "../src/config.js";
import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { OpenProjectError } from "../src/errors.js";
import {
  createWorkDesignContextClient,
  createWorkDesignGatewayClient,
} from "../src/work-design/clients.js";
import {
  createWorkDesignService,
  WorkDesignServiceError,
} from "../src/work-design/service.js";
import { WorkDesignUpstreamError } from "../src/work-design/http-client.js";

const NOW = new Date("2026-08-25T03:00:00Z");

function workDesignNode(overrides = {}) {
  return {
    id: "feature-1",
    kind: "Feature",
    title: "Deliver operator-visible planning",
    description: "One bounded planning outcome.",
    draft_body: "## What This Achieves\n\nA reviewable package plan.",
    remark: "Keep execution-only metadata out of Work Design.",
    children: [],
    ...overrides,
  };
}

function assistRequest(kind = "tree_advice") {
  const request = {
    schema_version: 1,
    request_id: `work-design-${kind}-1`,
    correlation_id: "correlation-1",
    delivery_id: "delivery-884",
    package_ref: "delivery-package:908",
    source_ref: "openproject://work_packages/908",
    source_revision: "version-17",
    operator: { id: "operator:workspace-owner", handle: "mfshaf7" },
    task: {
      kind,
      contract_ref: "oos.delivery-work-design.v1",
      version: "1.0",
    },
    operator_prompt: "Check whether this package has a coherent outcome boundary.",
  };
  if (kind === "context_advice") {
    request.context_draft = {
      decision: "proceed",
      note: "Continue into a bounded Work Design draft.",
    };
  } else {
    const tree = workDesignNode();
    request.tree_draft = {
      selected_node_id: tree.id,
      tree,
      tree_digest: canonicalDigest(tree),
    };
  }
  return request;
}

function applyRequest(overrides = {}) {
  const tree = workDesignNode({
    kind: "Epic",
    children: [
      workDesignNode({
        id: "story-1",
        kind: "User story",
        title: "Apply one bounded plan",
        draft_body: "## What This Achieves\n\nApplies one operator-accepted plan.",
      }),
    ],
  });
  return {
    schema_version: 1,
    request_id: "work-design-apply-1",
    correlation_id: "correlation-1",
    idempotency_key: "work-design-908-version-17",
    delivery_id: "delivery-884",
    package_ref: "delivery-package:908",
    source_ref: "openproject://work_packages/908",
    source_revision: "version-17",
    operator: { id: "operator:workspace-owner" },
    acceptance: {
      decision: "apply",
      accepted_at: "2026-08-25T03:05:00Z",
      accepted_by: "operator:workspace-owner",
      note: "Apply the reviewed tree.",
    },
    accepted_draft: {
      draft_id: "work-design-draft-1",
      draft_digest: canonicalDigest(tree),
      tree,
    },
    ...overrides,
  };
}

function sourceClient(sourceRevision = "version-17", activities = []) {
  return {
    async addWorkDesignApplicationEvent({ raw }) {
      const activity = {
        id: activities.length + 1,
        comment: raw,
        createdAt: NOW.toISOString(),
        userRef: "/api/v3/users/5",
      };
      activities.push(activity);
      return activity;
    },
    async getWorkDesignSourceRevision({ recordId }) {
      return {
        recordId,
        recordRef: `openproject://work_packages/${recordId}`,
        sourceRevision,
      };
    },
    async getWorkDesignAutomationUserRef() {
      return "/api/v3/users/5";
    },
    async listWorkDesignApplicationActivities({ offset = 1, pageSize = 100 } = {}) {
      const start = (offset - 1) * pageSize;
      return {
        count: Math.min(pageSize, Math.max(activities.length - start, 0)),
        items: structuredClone(activities.slice(start, start + pageSize)),
        offset,
        pageSize,
        total: activities.length,
      };
    },
  };
}

function readyProjection(request) {
  return {
    schema_version: 1,
    status: "ready",
    replayed: false,
    request_id: request.request_id,
    correlation_id: request.correlation_id,
    idempotency_key: request.idempotency_key,
    request_digest: `sha256:${"b".repeat(64)}`,
    binding: {
      request_id: request.request_id,
      correlation_id: request.correlation_id,
      idempotency_key: request.idempotency_key,
      workflow_session_id: request.workflow_session_id,
      execution_id: request.execution_id,
      delivery_id: request.delivery_id,
      package_ref: request.package_ref,
      source_ref: request.source_ref,
      source_revision: request.source_revision,
      caller_id: "operator-orchestration-service",
      operator_id: request.operator.id,
      task: request.task,
      requested_at: request.requested_at,
      context_digest: request.context_digest,
      budget_tokens: request.budget_tokens,
    },
    artifact_id: "artifact-1",
    artifact_digest: `sha256:${"c".repeat(64)}`,
    packet_ref: "/v1/context/packets/work-design-1",
    redaction_receipt_ref: "/v1/context/receipts/work-design-1",
    projection_receipt_ref: "/v1/context/work-design/projections/work-design-1",
    content: "Model-safe Work Design context.",
    admission_decision: {
      profile: "developer",
      raw_projection: "not_requested",
      redaction_safe: true,
    },
    timeline: {
      requested_at: request.requested_at,
      projected_at: request.requested_at,
    },
    authority: {
      may_select_or_invoke_model: false,
      may_approve_suggestion: false,
      may_mutate_delivery: false,
    },
  };
}

function gatewayResult(overrides = {}) {
  return {
    profile_id: "delivery-work-design-advisor-v1",
    policy_status: "active",
    policy_decision: "allow",
    decision_id: "correlation-1",
    generated_at: NOW.toISOString(),
    caller_id: "operator-orchestration-service/work-design-assist",
    invocation_path: "governed-ai-gateway",
    binding_selection_ref: "platform://profiles/delivery-work-design-advisor-v1",
    effective_selection: { revision: 2, configuration_digest: `sha256:${"a".repeat(64)}`, task: "delivery-work-design-advisor-v1/tree_advice",
      selection_ref: `ai-routing-selection:${"b".repeat(64)}`, attempts: [{ backend_id: "codex", model: "test-model", effort: "high", outcome: "suggestion-produced" }] },
    task: {
      kind: "tree_advice",
      contract_ref: "oos.delivery-work-design.v1",
      version: "1.0",
    },
    output: {
      confidence: "medium",
      required_operator_action: "review",
      text: "Keep one bounded outcome under the delivery epic.",
      draft_reply: { intent: "answer", message: "Keep one bounded outcome under the delivery epic.", edits: [] },
      affected_node_id: "feature-1",
      patch_proposal: {
        patch_type: "tree_shape",
        summary: "Keep one outcome per Feature branch.",
      },
    },
    audit_ref: "local-ledger:work-design-1",
    ...overrides,
  };
}

function service(overrides = {}) {
  return createWorkDesignService({
    clock: () => NOW,
    contextClient: {
      async project(request) {
        return readyProjection(request);
      },
    },
    deliveryService: {
      async applyDeliveryPlan() {
        return {
          delivery_id: "delivery-884",
          delivery_record_ref: "openproject://work_packages/884",
          plan_result: {
            created: [{ record_ref: "openproject://work_packages/1001" }],
            updated: [],
            reused: [],
            retired: [],
          },
        };
      },
    },
    gatewayClient: {
      async invoke() {
        return gatewayResult();
      },
    },
    openProjectClient: sourceClient(),
    ...overrides,
  });
}

test("Work Design composition config and clients preserve the OOS trust boundary", async () => {
  const contextBaseUrl =
    "http://context-governance-gateway-api.devint-context-governance-gateway-test.svc.cluster.local:8080";
  const gatewayBaseUrl =
    "http://governed-ai-gateway.devint-governed-ai-gateway-test.svc.cluster.local:8080";
  const callerSecret = "composition-secret-value";
  const config = loadConfig({
    CGG_WORK_DESIGN_BASE_URL: contextBaseUrl,
    CGG_WORK_DESIGN_CALLER_SECRET: callerSecret,
    GOVERNED_AI_GATEWAY_BASE_URL: gatewayBaseUrl,
  });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ options, url: String(url) });
    return new Response(JSON.stringify({ status: "ready" }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  };

  const contextClient = createWorkDesignContextClient({
    baseUrl: config.workDesign.contextBaseUrl,
    callerId: config.workDesign.contextCallerId,
    callerSecret: config.workDesign.contextCallerSecret,
    fetchImpl,
  });
  const gatewayClient = createWorkDesignGatewayClient({
    baseUrl: config.workDesign.gatewayBaseUrl,
    fetchImpl,
  });
  await contextClient.project({ request_id: "projection-1" });
  await gatewayClient.invoke({ request_id: "invocation-1" });

  assert.equal(calls[0].url, `${contextBaseUrl}/v1/context/work-design/projections`);
  assert.equal(
    calls[0].options.headers["x-cgg-caller-id"],
    "operator-orchestration-service",
  );
  assert.equal(calls[0].options.headers["x-cgg-caller-secret"], callerSecret);
  assert.equal(calls[1].url, `${gatewayBaseUrl}/v1/governed-ai/invoke`);
  assert.equal(calls[1].options.headers["x-cgg-caller-secret"], undefined);
  assert.equal(calls[1].options.headers["x-cgg-caller-id"], undefined);
});

test("Work Design clients fail closed when composition endpoints are absent", async () => {
  const contextClient = createWorkDesignContextClient({
    baseUrl: "",
    callerId: "operator-orchestration-service",
    callerSecret: "",
  });
  const gatewayClient = createWorkDesignGatewayClient({ baseUrl: "" });

  await assert.rejects(
    contextClient.project({ request_id: "projection-1" }),
    (error) =>
      error instanceof WorkDesignUpstreamError &&
      error.code === "upstream_not_configured" &&
      error.statusCode === 503,
  );
  await assert.rejects(
    gatewayClient.invoke({ request_id: "invocation-1" }),
    (error) =>
      error instanceof WorkDesignUpstreamError &&
      error.code === "upstream_not_configured" &&
      error.statusCode === 503,
  );
});

test("Work Design assist binds current source, CGG projection, and governed advice", async () => {
  let projectionRequest;
  let gatewayRequest;
  const runtime = service({
    contextClient: {
      async project(request) {
        projectionRequest = request;
        return readyProjection(request);
      },
    },
    gatewayClient: {
      async invoke(request) {
        gatewayRequest = request;
        return gatewayResult();
      },
    },
  });

  const result = await runtime.assist({
    callerId: "governance-operations-console",
    packageId: "delivery-package:908",
    request: assistRequest(),
  });

  assert.equal(result.status, "ready");
  assert.equal(result.evidence.gateway_audit_ref, "local-ledger:work-design-1");
  assert.equal(result.evidence.effective_selection.attempts[0].effort, "high");
  assert.equal(
    projectionRequest.context_digest,
    `sha256:${createHash("sha256").update(projectionRequest.context).digest("hex")}`,
  );
  assert.equal(projectionRequest.task.model_profile_id, "delivery-work-design-advisor-v1");
  assert.equal(gatewayRequest.profile_id, "delivery-work-design-advisor-v1");
  assert.match(gatewayRequest.input.task_instruction, /role=work-design-tree\./);
  assert.equal(gatewayRequest.operator_acceptance_state, "not-recorded");
  assert.equal(
    gatewayRequest.input.model_safe_packet.content,
    "Model-safe Work Design context.",
  );
});

test("Work Design assist fails closed when the governed profile is inactive", async () => {
  const runtime = service({
    gatewayClient: {
      async invoke() {
        throw new WorkDesignUpstreamError("upstream_rejected", "denied", {
          payload: {
            reasons: ["profile-not-active"],
            audit_ref: "local-ledger:denied-1",
          },
          statusCode: 403,
        });
      },
    },
  });

  await assert.rejects(
    runtime.assist({
      callerId: "governance-operations-console",
      packageId: "delivery-package:908",
      request: assistRequest(),
    }),
    (error) =>
      error instanceof WorkDesignServiceError &&
      error.code === "ai_profile_inactive" &&
      error.auditRef === "local-ledger:denied-1",
  );
});

test("Work Design local draft scope enters digest-bound CGG content and keeps the configured profile", async () => {
  const request = assistRequest();
  request.draft_scope = { response_format: "Return inert JSON advice text", conversation: [{ role: "operator", text: "Keep my manual Feature" }],
    scope: { role: "work-design-tree", ref: "tree:feature-1", packageRef: request.package_ref,
      sourceRef: request.source_ref, sourceRevision: request.source_revision, context: "Local tree draft",
      fields: [{ key: "tree", label: "Tree", kind: "tree", value: request.tree_draft.tree }] } };
  let admitted;
  const runtime = service({ contextClient: { async project(input) { admitted = input; return readyProjection(input); } } });
  const result = await runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request });
  assert.deepEqual(JSON.parse(JSON.parse(admitted.context).draft_scope), request.draft_scope);
  assert.equal(admitted.context_digest, `sha256:${createHash("sha256").update(admitted.context).digest("hex")}`);
  assert.equal(result.evidence.model_profile_id, "delivery-work-design-advisor-v1");
  assert.equal(admitted.budget_tokens, 32000);
  assert.equal(JSON.parse(admitted.context).tree_draft.tree_source, "draft_scope.scope.fields.tree");
  assert.equal(JSON.parse(admitted.context).tree_draft.tree, undefined);
  for (const changed of [{ sourceRevision: "version-18" }, { sourceRef: "openproject://work_packages/999" }, { packageRef: "delivery-package:999" }, { role: "work-design-context" }]) {
    admitted = null;
    const invalid = structuredClone(request); Object.assign(invalid.draft_scope.scope, changed);
    await assert.rejects(runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request: invalid }), (error) => error.code === "request_invalid");
    assert.equal(admitted, null);
  }
});

test("complete larger architecture context is admitted once and cancellation reaches both bounded clients", async () => {
  const request = assistRequest("context_advice");
  const complete = "Supplied architecture, private source custody and recovery boundaries. ".repeat(800) + "ARCHITECTURE_END";
  request.draft_scope = { response_format: "Native bounded answer", conversation: [],
    scope: { role: "work-design-context", ref: "context:908", packageRef: request.package_ref,
      sourceRef: request.source_ref, sourceRevision: request.source_revision, context: complete,
      fields: [{ key: "note", label: "Architecture note", value: request.context_draft.note }] } };
  const before = structuredClone(request), controller = new AbortController();
  let admitted, contextSignal, gatewaySignal;
  const runtime = service({
    contextClient: { async project(input, { signal }) { admitted = input; contextSignal = signal; return readyProjection(input); } },
    gatewayClient: { async invoke(input, { signal }) { gatewaySignal = signal;
      const reply = gatewayResult();
      return { ...reply, task: input.task, effective_selection: { ...reply.effective_selection, task: "delivery-work-design-advisor-v1/context_advice" },
        output: { ...reply.output, affected_node_id: null, patch_proposal: null } };
    } },
  });
  await runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request, signal: controller.signal });
  const projected = JSON.parse(admitted.context);
  assert.equal(JSON.parse(projected.draft_scope).scope.context, complete);
  assert.equal(projected.context_draft.note_source, "draft_scope.scope.fields.note");
  assert.equal(projected.context_draft.note, undefined);
  assert.equal(contextSignal, controller.signal); assert.equal(gatewaySignal, controller.signal);
  assert.deepEqual(request, before);
});

test("busy, unknown completion and model input capacity preserve their original evidence without replay", async () => {
  const cases = [
    { outcome: "provider-busy", code: "ai_provider_busy", status: 429, retryable: true },
    { outcome: "provider-completion-unknown", code: "ai_completion_unknown", status: 503, retryable: false },
    { outcome: "provider-context-exceeded", code: "ai_context_capacity_exceeded", status: 413, retryable: false },
  ];
  for (const item of cases) {
    let invocations = 0;
    const runtime = service({ gatewayClient: { async invoke() {
      invocations++;
      throw new WorkDesignUpstreamError("upstream_rejected", "Gateway denied", { statusCode: 503, retryable: true,
        payload: { reasons: ["no-suitable-fallback"], audit_ref: "audit:original",
          effective_selection: { attempts: [{ outcome: item.outcome }] } } });
    } } });
    const request = assistRequest();
    await assert.rejects(runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request }), error => {
      assert.equal(error.code, item.code); assert.equal(error.statusCode, item.status);
      assert.equal(error.retryable, item.retryable); assert.equal(error.toResponse().audit_ref, "audit:original"); return true;
    });
    assert.equal(invocations, 1);
  }
});

test("context and tree advice send distinct task purposes without widening evidence or draft authority", async () => {
  const invocations = [];
  const runtime = service({ gatewayClient: { async invoke(input) {
    invocations.push(input);
    const result = gatewayResult();
    return { ...result, task: input.task,
      effective_selection: { ...result.effective_selection, task: `delivery-work-design-advisor-v1/${input.task.kind}` },
      output: { ...result.output, affected_node_id: null, patch_proposal: null,
        text: JSON.stringify({ intent: "answer", message: "Review the supplied system evidence; no edit requested.", edits: [] }) } };
  } } });
  for (const kind of ["context_advice", "tree_advice"]) {
    const request = assistRequest(kind);
    request.operator_prompt = kind === "context_advice"
      ? "Does this plan/code/test diagram explain our system? Answer only; do not edit."
      : "Review the ART work breakdown against the accepted architecture.";
    const original = structuredClone(request);
    const result = await runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request });
    assert.deepEqual(request, original);
    assert.equal(result.text, "Keep one bounded outcome under the delivery epic.");
    assert.equal(invocations.at(-1).input.operator_prompt, request.operator_prompt);
  }
  const context = invocations[0].input.task_instruction;
  const tree = invocations[1].input.task_instruction;
  assert.match(context, /system under design/);
  assert.match(context, /current behavior, proposed changes and unknowns/);
  assert.match(context, /plan\/code\/test\/review task sequence alone cannot/);
  assert.match(context, /without inventing services/);
  assert.match(context, /no required diagram format, component count or keyword test/);
  assert.match(context, /Answer questions without edits/);
  assert.match(tree, /decompose delivery outcomes into ART work/);
  assert.match(context, /separate distinct points with blank lines/);
  assert.match(tree, /separate distinct points with blank lines/);
  assert.match(context, /`# Descriptive title` once and `## Section heading`/);
  assert.doesNotMatch(tree, /`# Descriptive title` once/);
  assert.match(tree, /destination field's required schema, scaffold, template/);
  assert.notEqual(context, tree);
});

test("native fractional canvas coordinates remain exact JSON advice without relaxing ART canonical numbers", async () => {
  const request = assistRequest();
  request.task.kind = "context_advice";
  delete request.tree_draft;
  request.context_draft = { decision: "proceed", note: "Preserve the manual diagram." };
  const board = { customItems: [{ id: "manual", kind: "note", label: "Manual note", detail: "Keep exact geometry", x: 120.5, y: 312.125 }],
    positions: { source: { x: 10.25, y: 20.75 } }, connections: [], removedCoreIds: [],
    sketchStrokes: [{ id: "manual-sketch", width: 1.5, points: [{ x: 0.125, y: 0.875 }] }], templateTrays: [], style: "architecture" };
  request.draft_scope = { scope: { role: "work-design-context", ref: "delivery-884", packageRef: request.package_ref,
    sourceRef: request.source_ref, sourceRevision: request.source_revision, context: "Selected real canvas",
    fields: [{ key: "board", label: "Diagram", kind: "board", value: board }], readOnly: false },
    response_format: "Return inert JSON advice text; answer questions without edits.", conversation: [] };
  assert.throws(() => canonicalDigest(board), /floating-point/, "canonical ART artifacts retain their integer restriction");
  let admitted; let invoked;
  const runtime = service({
    contextClient: { async project(input) { admitted = input; return { ...readyProjection(input), content: input.context }; } },
    gatewayClient: { async invoke(input) {
      invoked = input;
      const original = gatewayResult();
      return { ...original, task: input.task, decision_id: request.correlation_id,
        effective_selection: { ...original.effective_selection, task: "delivery-work-design-advisor-v1/context_advice" },
        output: { ...original.output, affected_node_id: null, patch_proposal: null,
          text: "Native structured draft suggestion",
          draft_reply: { intent: "draft", message: "Add the requested component and retain manual geometry.", edits: [{
            field: "board", value_type: "board", text_value: null, tree_patch: null,
            board_patch: { addItems: [{ id: "runner", kind: "component", label: "Runner", detail: "Bounded runtime",
              x: 440.5, y: 310.125, width: null, height: null, tone: null, diagramType: null }],
              updateItems: [], removeItemIds: [], addConnections: [], removeConnectionIds: [] },
          }] } } };
    } },
  });
  const result = await runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request });
  const projected = JSON.parse(admitted.context);
  assert.equal(typeof projected.draft_scope, "string");
  assert.deepEqual(JSON.parse(projected.draft_scope), request.draft_scope);
  assert.deepEqual(JSON.parse(JSON.parse(invoked.input.model_safe_packet.content).draft_scope).scope.fields[0].value, board);
  assert.equal(admitted.context_digest, `sha256:${createHash("sha256").update(admitted.context).digest("hex")}`);
  assert.equal(result.evidence.model_profile_id, "delivery-work-design-advisor-v1");
  assert.equal(result.task_kind, "context_advice");
  assert.equal(JSON.parse(result.text).edits[0].value.addItems[0].x, 440.5);
  assert.equal("draft_reply" in result, false, "The public HTTP envelope stays compatible.");
  assert.deepEqual(request.draft_scope.scope.fields[0].value, board);
});

test("Work Design rejects malformed native advice before returning ready draft evidence", async () => {
  const request = assistRequest();
  request.draft_scope = { response_format: "Legacy inert draft envelope", conversation: [],
    scope: { role: "work-design-tree", ref: "tree:feature-1", packageRef: request.package_ref,
      sourceRef: request.source_ref, sourceRevision: request.source_revision, context: "Local tree",
      fields: [{ key: "tree", label: "Tree", kind: "tree", value: request.tree_draft.tree }] } };
  for (const native of [undefined, { message: "Missing intent", edits: [] },
    { intent: "draft", message: "Wrong patch", edits: [{ field: "tree", value_type: "tree", text_value: null, board_patch: null, tree_patch: [{ op: "add" }] }] }]) {
    const output = { ...gatewayResult().output, draft_reply: native };
    const runtime = service({ gatewayClient: { async invoke() { return gatewayResult({ output }); } } });
    await assert.rejects(runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request }),
      error => error.code === "ai_output_invalid" && error.statusCode === 502 && /No draft was changed/.test(error.message));
  }
});

test("Work Design assist rejects stale source and malformed model output", async () => {
  const digestMismatch = assistRequest();
  digestMismatch.tree_draft.tree_digest = `sha256:${"d".repeat(64)}`;
  await assert.rejects(
    service().assist({
      callerId: "governance-operations-console",
      packageId: "delivery-package:908",
      request: digestMismatch,
    }),
    (error) => error.code === "request_invalid",
  );

  await assert.rejects(
    service({ openProjectClient: sourceClient("version-18") }).assist({
      callerId: "governance-operations-console",
      packageId: "delivery-package:908",
      request: assistRequest(),
    }),
    (error) => error.code === "accepted_draft_stale" && error.statusCode === 409,
  );

  await assert.rejects(
    service({
      gatewayClient: {
        async invoke() {
          return gatewayResult({ output: { text: "Missing typed fields." } });
        },
      },
    }).assist({
      callerId: "governance-operations-console",
      packageId: "delivery-package:908",
      request: assistRequest(),
    }),
    (error) => error.code === "ai_output_invalid" && error.statusCode === 502,
  );
});

test("Work Design assist preserves a CGG admission denial as a bounded error", async () => {
  const runtime = service({
    contextClient: {
      async project() {
        throw new WorkDesignUpstreamError("upstream_rejected", "unsafe", {
          payload: {
            detail: {
              code: "context_projection_unsafe",
              message: "Projection is not safe.",
              retryable: false,
            },
          },
          statusCode: 400,
        });
      },
    },
  });

  await assert.rejects(
    runtime.assist({
      callerId: "governance-operations-console",
      packageId: "delivery-package:908",
      request: assistRequest(),
    }),
    (error) =>
      error.code === "context_admission_denied" && error.retryable === false,
  );
});

test("Work Design apply maps the accepted tree into the canonical Delivery writer", async () => {
  const calls = [];
  const runtime = service({
    deliveryService: {
      async applyDeliveryPlan(input) {
        calls.push(input);
        return {
          delivery_id: "delivery-884",
          delivery_record_ref: "openproject://work_packages/884",
          plan_result: {
            created: [{ record_ref: "openproject://work_packages/1001" }],
            updated: [],
            reused: [],
            retired: [],
          },
        };
      },
    },
  });
  const request = applyRequest();
  const result = await runtime.apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });

  assert.equal(result.status, "applied");
  assert.equal(result.applied_at, request.acceptance.accepted_at);
  assert.deepEqual(result.target.created_refs, ["openproject://work_packages/1001"]);
  assert.equal(calls[0].recordId, "delivery-884");
  assert.equal(calls[0].reconcileMissing, "ignore");
  assert.equal(
    calls[0].plan.epic_updates.description,
    request.accepted_draft.tree.draft_body,
  );
  assert.deepEqual(calls[0].plan.items, [
    {
      type: "User story",
      subject: "Apply one bounded plan",
      description: "## What This Achieves\n\nApplies one operator-accepted plan.",
      children: [],
    },
  ]);
});

test("Work Design apply reconciles identical replay and rejects conflicting replay", async () => {
  let applyCount = 0;
  const runtime = service({
    deliveryService: {
      async applyDeliveryPlan() {
        applyCount += 1;
        return {
          delivery_id: "delivery-884",
          delivery_record_ref: "openproject://work_packages/884",
          plan_result: {
            created: [],
            updated: [],
            reused: [{ record_ref: "openproject://work_packages/1001" }],
            retired: [],
          },
        };
      },
    },
  });
  const request = applyRequest();
  const first = await runtime.apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });
  const replay = await runtime.apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });

  assert.equal(first.status, "reconciled");
  assert.equal(replay.status, "reconciled");
  assert.equal(replay.receipt.digest, first.receipt.digest);
  assert.equal(applyCount, 1);

  const conflict = structuredClone(request);
  conflict.acceptance.note = "A conflicting accepted request.";
  await assert.rejects(
    runtime.apply({
      callerId: "governance-operations-console",
      packageId: conflict.package_ref,
      request: conflict,
    }),
    (error) => error.code === "apply_conflict" && error.statusCode === 409,
  );
});

test("Work Design apply reconstructs a durable replay after service restart", async () => {
  const activities = [];
  const openProjectClient = sourceClient("version-17", activities);
  let applyCount = 0;
  const deliveryService = {
    async applyDeliveryPlan() {
      applyCount += 1;
      return {
        delivery_id: "delivery-884",
        delivery_record_ref: "openproject://work_packages/884",
        plan_result: {
          created: [{ record_ref: "openproject://work_packages/1001" }],
          updated: [],
          reused: [],
          retired: [],
        },
      };
    },
  };
  const request = applyRequest();
  const first = await service({ deliveryService, openProjectClient }).apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });
  const restarted = service({ deliveryService, openProjectClient });
  const replay = await restarted.apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });

  assert.equal(applyCount, 1);
  assert.equal(first.receipt.ref, "openproject://work_packages/908/activities/2");
  assert.equal(replay.receipt.ref, first.receipt.ref);
  assert.equal(replay.receipt.digest, first.receipt.digest);
  assert.equal(replay.status, "reconciled");
  assert.equal(activities.length, 2);
});

test("Work Design projection exposes current source and durable application history", async () => {
  const activities = [];
  const openProjectClient = sourceClient("version-17", activities);
  const runtime = service({ openProjectClient });
  const request = applyRequest();
  const applied = await runtime.apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });

  const projection = await service({ openProjectClient }).project({
    callerId: "governance-operations-console",
    correlationId: "projection-correlation-1",
    packageId: request.package_ref,
    sourceRef: request.source_ref,
  });

  assert.equal(projection.state, "applied");
  assert.equal(projection.source.revision, "version-17");
  assert.equal(projection.pending_application_id, null);
  assert.equal(projection.latest_application.application_id, applied.application_id);
  assert.deepEqual(projection.history, [projection.latest_application]);
});

test("Work Design projection accepts the initial OpenProject source revision", async () => {
  const runtime = service({ openProjectClient: sourceClient("version-0") });

  const projection = await runtime.project({
    callerId: "governance-operations-console",
    correlationId: "projection-version-zero",
    packageId: "delivery-package:908",
    sourceRef: "openproject://work_packages/908",
  });

  assert.equal(projection.source.revision, "version-0");
  assert.equal(projection.state, "not-applied");
});

test("Work Design projection rejects malformed trusted receipt history", async () => {
  const activities = [{
    id: 1,
    comment: "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {not-json}",
    createdAt: NOW.toISOString(),
    userRef: "/api/v3/users/5",
  }];
  const runtime = service({
    openProjectClient: sourceClient("version-17", activities),
  });

  await assert.rejects(
    runtime.project({
      callerId: "governance-operations-console",
      correlationId: "projection-correlation-1",
      packageId: "delivery-package:908",
      sourceRef: "openproject://work_packages/908",
    }),
    (error) =>
      error instanceof WorkDesignServiceError &&
      error.code === "receipt_history_invalid" &&
      error.statusCode === 502,
  );
});

test("Work Design projection ignores foreign activity and requires receipt authority", async () => {
  const foreignActivities = [{
    id: 1,
    comment: "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {not-json}",
    createdAt: NOW.toISOString(),
    userRef: "/api/v3/users/99",
  }];
  const projection = await service({
    openProjectClient: sourceClient("version-17", foreignActivities),
  }).project({
    callerId: "governance-operations-console",
    correlationId: "projection-correlation-1",
    packageId: "delivery-package:908",
    sourceRef: "openproject://work_packages/908",
  });
  assert.equal(projection.state, "not-applied");

  const missingAuthority = sourceClient();
  missingAuthority.getWorkDesignAutomationUserRef = async () => null;
  await assert.rejects(
    service({ openProjectClient: missingAuthority }).project({
      callerId: "governance-operations-console",
      correlationId: "projection-correlation-2",
      packageId: "delivery-package:908",
      sourceRef: "openproject://work_packages/908",
    }),
    (error) =>
      error.code === "backend_projection_failed" && error.statusCode === 502,
  );
});

test("Work Design apply recovers an intent after completion custody fails", async () => {
  const activities = [];
  let completionWriteFails = true;
  const openProjectClient = sourceClient("version-17", activities);
  const addEvent = openProjectClient.addWorkDesignApplicationEvent;
  openProjectClient.addWorkDesignApplicationEvent = async ({ raw }) => {
    if (raw.includes('"event_type":"apply-completed"') && completionWriteFails) {
      completionWriteFails = false;
      throw new OpenProjectError(
        "backend_unavailable",
        "Completion activity response was unavailable.",
        503,
      );
    }
    return addEvent({ raw });
  };
  let applyCount = 0;
  const deliveryService = {
    async applyDeliveryPlan() {
      applyCount += 1;
      return {
        delivery_id: "delivery-884",
        delivery_record_ref: "openproject://work_packages/884",
        plan_result: applyCount === 1
          ? {
              created: [{ record_ref: "openproject://work_packages/1001" }],
              updated: [],
              reused: [],
              retired: [],
            }
          : {
              created: [],
              updated: [],
              reused: [{ record_ref: "openproject://work_packages/1001" }],
              retired: [],
            },
      };
    },
  };
  const request = applyRequest();

  await assert.rejects(
    service({ deliveryService, openProjectClient }).apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
    (error) =>
      error.code === "receipt_persistence_failed" && error.retryable === true,
  );
  assert.equal(activities.length, 1);

  const recovered = await service({ deliveryService, openProjectClient }).apply({
    callerId: "governance-operations-console",
    packageId: request.package_ref,
    request,
  });
  assert.equal(applyCount, 2);
  assert.equal(recovered.status, "reconciled");
  assert.deepEqual(recovered.target.created_refs, []);
  assert.deepEqual(recovered.target.reused_refs, ["openproject://work_packages/1001"]);
  assert.equal(activities.length, 2);
});

test("Work Design apply serializes concurrent requests around durable truth", async () => {
  const activities = [];
  const openProjectClient = sourceClient("version-17", activities);
  let applyCount = 0;
  const runtime = service({
    openProjectClient,
    deliveryService: {
      async applyDeliveryPlan() {
        applyCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          delivery_id: "delivery-884",
          delivery_record_ref: "openproject://work_packages/884",
          plan_result: {
            created: [{ record_ref: "openproject://work_packages/1001" }],
            updated: [],
            reused: [],
            retired: [],
          },
        };
      },
    },
  });
  const request = applyRequest();
  const [first, second] = await Promise.all([
    runtime.apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
    runtime.apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
  ]);

  assert.equal(applyCount, 1);
  assert.equal(first.receipt.ref, second.receipt.ref);
  assert.equal(second.status, "reconciled");
});

test("Work Design projection maps source read failure to its read contract", async () => {
  const openProjectClient = sourceClient();
  openProjectClient.getWorkDesignSourceRevision = async () => {
    throw new OpenProjectError(
      "backend_unavailable",
      "Source projection is unavailable.",
      503,
    );
  };

  await assert.rejects(
    service({ openProjectClient }).project({
      callerId: "governance-operations-console",
      correlationId: "projection-correlation-1",
      packageId: "delivery-package:908",
      sourceRef: "openproject://work_packages/908",
    }),
    (error) =>
      error.code === "backend_projection_failed" &&
      error.statusCode === 503 &&
      error.retryable === true,
  );
});

test("Work Design projection rejects mismatched backend source identity", async () => {
  const openProjectClient = sourceClient();
  openProjectClient.getWorkDesignSourceRevision = async () => ({
    recordId: 909,
    recordRef: "openproject://work_packages/909",
    sourceRevision: "version-17",
  });

  await assert.rejects(
    service({ openProjectClient }).project({
      callerId: "governance-operations-console",
      correlationId: "projection-correlation-1",
      packageId: "delivery-package:908",
      sourceRef: "openproject://work_packages/908",
    }),
    (error) =>
      error.code === "backend_projection_failed" && error.statusCode === 502,
  );
});

test("Work Design projection keeps a stable bounded public history", async () => {
  const activities = [];
  let tick = 0;
  const runtime = service({
    clock: () => new Date(NOW.getTime() + tick++ * 1000),
    openProjectClient: sourceClient("version-17", activities),
  });
  let finalApplicationId = null;
  for (let index = 1; index <= 101; index += 1) {
    const request = applyRequest({
      correlation_id: `correlation-${index}`,
      idempotency_key: `work-design-908-version-17-${index}`,
      request_id: `work-design-apply-${index}`,
    });
    const result = await runtime.apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    });
    finalApplicationId = result.application_id;
  }

  const projection = await runtime.project({
    callerId: "governance-operations-console",
    correlationId: "projection-correlation-1",
    packageId: "delivery-package:908",
    sourceRef: "openproject://work_packages/908",
  });
  assert.equal(projection.history.length, 100);
  assert.equal(projection.latest_application.application_id, finalApplicationId);
});

test("Work Design apply fails closed on invalid acceptance and backend outcomes", async () => {
  const mismatch = applyRequest();
  mismatch.acceptance.accepted_by = "another-operator";
  await assert.rejects(
    service().apply({
      callerId: "governance-operations-console",
      packageId: mismatch.package_ref,
      request: mismatch,
    }),
    (error) => error.code === "request_invalid" && error.statusCode === 400,
  );

  const request = applyRequest();
  await assert.rejects(
    service({
      deliveryService: {
        async applyDeliveryPlan() {
          throw new OpenProjectError(
            "validation_failure",
            "The accepted plan is not valid.",
            422,
          );
        },
      },
    }).apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
    (error) =>
      error.code === "backend_application_failed" &&
      error.statusCode === 422 &&
      error.retryable === false,
  );

  await assert.rejects(
    service({
      deliveryService: {
        async applyDeliveryPlan() {
          return { delivery_id: "delivery-884", plan_result: null };
        },
      },
    }).apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
    (error) => error.code === "backend_readback_incomplete",
  );

  await assert.rejects(
    service({
      deliveryService: {
        async applyDeliveryPlan() {
          return {
            delivery_id: "delivery-884",
            delivery_record_ref: null,
            plan_result: { created: [], updated: [], reused: [], retired: [] },
          };
        },
      },
    }).apply({
      callerId: "governance-operations-console",
      packageId: request.package_ref,
      request,
    }),
    (error) => error.code === "backend_readback_incomplete",
  );
});

test("unassigned workflow offers model setup without retrying a provider", async () => {
  const runtime = service({ gatewayClient: { async invoke(input) {
    throw new WorkDesignUpstreamError("upstream_rejected", "Gateway denied", { statusCode: 503, retryable: true,
      payload: { policy_decision: "deny", reasons: ["model-not-configured"], audit_ref: "local-ledger:" + "a".repeat(64),
        effective_selection: { revision: 0, configuration_digest: "sha256:" + "b".repeat(64),
          selection_ref: "ai-routing-selection:" + "c".repeat(64), task: input.profile_id + "/" + input.task.kind, attempts: [] } } });
  } } });
  const request = assistRequest();
  await assert.rejects(runtime.assist({ callerId: "governance-operations-console", packageId: request.package_ref, request }),
    { code: "ai_invocation_denied", statusCode: 409, retryable: false, message: /Models & routing/ });
});
