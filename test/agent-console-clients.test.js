import test from "node:test";
import assert from "node:assert/strict";
import { createAgentConsoleGatewayClient, createAgentConsoleContextClient } from "../src/agent-console/clients.js";

const invocation = { profile_id: "agent-console-assistant-v1", task: { kind: "assistant_response" } };
function failedTurn(outcome) {
  return { policy_decision: "deny", reasons: [outcome === "provider-busy" ? "no-suitable-fallback" : outcome],
    audit_ref: "local-ledger:" + "a".repeat(64), effective_selection: {
      revision: 28, configuration_digest: "sha256:" + "b".repeat(64), selection_ref: "ai-routing-selection:" + "c".repeat(64),
      task: invocation.profile_id + "/" + invocation.task.kind,
      attempts: [{ backend_id: "local-ollama", model: "local-model", effort: null, outcome }],
    } };
}

test("a missing model needs setup, with a bound audit and no provider attempts", async () => {
  const payload = failedTurn("model-not-configured");
  payload.effective_selection.attempts = [];
  const client = createAgentConsoleGatewayClient({ baseUrl: "http://model.test",
    fetchImpl: async () => Response.json(payload, { status: 503 }) });
  await assert.rejects(client.invoke(invocation), { code: "agent_console_ai_model_not_configured",
    statusCode: 409, message: /Models & routing/ });
  payload.effective_selection.attempts = failedTurn("provider-busy").effective_selection.attempts;
  await assert.rejects(client.invoke(invocation), { code: "agent_console_upstream_rejected" });
  payload.effective_selection.attempts = [];
  payload.effective_selection.task = "wrong/task";
  await assert.rejects(client.invoke(invocation), { code: "governed_ai_selection_invalid" });
});

test("actual gateway outcomes retain busy, context capacity and completion uncertainty instead of claiming access rejection", async () => {
  for (const [outcome, code, status] of [["provider-busy", "agent_console_ai_provider_busy", 429], ["provider-context-exceeded", "agent_console_ai_context_capacity_exceeded", 413], ["provider-completion-unknown", "agent_console_ai_completion_unknown", 503]]) {
    let calls = 0;
    const payload = failedTurn(outcome);
    const client = createAgentConsoleGatewayClient({ baseUrl: "http://model.test", fetchImpl: async () => { calls++; return Response.json(payload, { status: 503 }); } });
    await assert.rejects(client.invoke(invocation), error => error.code === code && error.statusCode === status && error.details.audit_ref === payload.audit_ref);
    assert.equal(calls, 1, "classifying an outcome must never replay inference");
  }
});

test("real denials and unrelated context-owner errors keep their distinct rejection path", async () => {
  const denied = createAgentConsoleGatewayClient({ baseUrl: "http://model.test", fetchImpl: async () => Response.json({ policy_decision: "deny", reasons: ["caller-denied"], effective_selection: { attempts: [{ outcome: "provider-busy" }] } }, { status: 403 }) });
  await assert.rejects(denied.invoke({}), error => error.statusCode === 403 && error.code === "agent_console_upstream_rejected");
  const context = createAgentConsoleContextClient({ baseUrl: "http://context.test", callerId: "test", callerSecret: "test-only", fetchImpl: async () => Response.json({ effective_selection: { attempts: [{ outcome: "provider-busy" }] } }, { status: 422 }) });
  await assert.rejects(context.project({}), error => error.statusCode === 422 && error.code === "agent_console_upstream_rejected");
});

test("an unrelated or incomplete rejection cannot be represented as a model limit", async () => {
  const failure = failedTurn("provider-context-exceeded");
  for (const [payload, code] of [
    [{ ...failure, reasons: ["caller-denied"] }, "agent_console_upstream_rejected"],
    [{ ...failure, audit_ref: null }, "agent_console_upstream_rejected"],
    [{ ...failure, effective_selection: { ...failure.effective_selection, task: "other/task" } }, "governed_ai_selection_invalid"],
  ]) {
    const client = createAgentConsoleGatewayClient({ baseUrl: "http://model.test", fetchImpl: async () => Response.json(payload, { status: 503 }) });
    await assert.rejects(client.invoke(invocation), error => error.code === code);
  }
});
