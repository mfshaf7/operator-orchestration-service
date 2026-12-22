import { canonicalStringify } from "../delivery-art/canonical-json.js";
import { HttpError } from "../errors.js";
import { selectionEvidence, unassignedModelMessage } from "../model-operations/selection-evidence.js";

const MAX_RESPONSE_BYTES = 512 * 1024;

// A failed invocation is also marked deny. Only a recorded, task-bound
// attempt from the gateway can distinguish it from a policy rejection.
function routedFailure(response, payload, invocation) {
  if (!invocation || response.status !== 503 || payload?.policy_decision !== "deny" ||
      typeof payload.audit_ref !== "string" || !/^local-ledger:[a-f0-9]{64}$/.test(payload.audit_ref) ||
      !Array.isArray(payload.reasons) || payload.reasons.length !== 1 || !payload.effective_selection) return null;
  const { effective_selection: evidence } = selectionEvidence(payload, {
    profileId: invocation.profile_id, taskKind: invocation.task?.kind,
  });
  const outcomes = evidence.attempts.map(attempt => attempt.outcome);
  const last = outcomes.at(-1);
  if (outcomes.every(value => value === "provider-busy") && last && payload.reasons[0] === "no-suitable-fallback") return last;
  if (last !== payload.reasons[0] || outcomes.slice(0, -1).some(value => !["provider-busy", "provider-unavailable"].includes(value))) return null;
  return last;
}

async function responseJson(response, label, invocation) {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new HttpError(502, "agent_console_upstream_oversized", `${label} response exceeded the bounded limit.`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new HttpError(502, "agent_console_upstream_invalid", `${label} returned invalid JSON.`);
  }
  if (!response.ok) {
    const missing = invocation && unassignedModelMessage(response.status, payload, invocation.profile_id, invocation.task?.kind);
    if (missing) throw new HttpError(409, "agent_console_ai_model_not_configured", missing, payload);
    const failure = routedFailure(response, payload, invocation);
    if (failure === "provider-completion-unknown")
      throw new HttpError(503, "agent_console_ai_completion_unknown", "The model may still finish. Your draft is saved. No request was repeated.", payload);
    if (failure === "provider-busy")
      throw new HttpError(429, "agent_console_ai_provider_busy", "The selected AI account is busy. Your draft is saved. Wait for the other request to finish before asking again.", payload);
    if (failure === "provider-context-exceeded")
      throw new HttpError(413, "agent_console_ai_context_capacity_exceeded", "The model cannot fit this request. Select a model with more room or send less context. Nothing was removed.", payload);
    throw new HttpError(
      response.status >= 500 ? 503 : response.status,
      "agent_console_upstream_rejected",
      `${label} rejected the request.`,
      payload,
    );
  }
  return payload;
}

function postClient({ baseUrl, fetchImpl, headers, label, modelOutcome = false }) {
  return async (path, body, { signal } = {}) => {
    if (!baseUrl) {
      throw new HttpError(503, "agent_console_upstream_not_configured", `${label} is not configured.`);
    }
    const response = await fetchImpl(new URL(path, baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: canonicalStringify(body),
      signal,
    });
    return responseJson(response, label, modelOutcome ? body : null);
  };
}

export function createAgentConsoleContextClient({ baseUrl, callerId, callerSecret, fetchImpl = globalThis.fetch }) {
  const post = postClient({
    baseUrl,
    fetchImpl,
    headers: {
      "x-cgg-caller-id": callerId,
      "x-cgg-caller-secret": callerSecret,
    },
    label: "CGG Agent Console projection",
  });
  return { project: (request, options) => post("/v1/context/agent-console/projections", request, options) };
}

export function createAgentConsoleGatewayClient({ baseUrl, fetchImpl = globalThis.fetch }) {
  const post = postClient({ baseUrl, fetchImpl, headers: {}, label: "governed Agent Console model access", modelOutcome: true });
  return { invoke: (request, options) => post("/v1/governed-ai/invoke", { ...request, selection_evidence_version: 1 }, options) };
}
