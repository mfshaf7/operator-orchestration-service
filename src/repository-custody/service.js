import { githubReadFailure } from "../github-read.js";
import { canonicalDigest } from "../delivery-art/canonical-json.js";
import { HttpError } from "../errors.js";
import {
  artifactReference,
  assertStoredCustodyArtifacts,
  assertRepositoryCustodyReceipt,
  assertRepositoryCustodyRequest,
  assertRepositoryCustodyWorkflowResult,
  repositoryCustodyAuthority,
  withArtifactIntegrity,
} from "./contracts.js";
import { RepositoryCustodyStoreError } from "./store.js";

function tokenFor(request) {
  return canonicalDigest({
    request_id: request.request_id,
    request_digest: request.request_digest,
  }).slice(7, 31);
}

function readbackReference(readback) {
  const digest = readback.integrity.content_digest;
  return artifactReference(
    `oos://readbacks/repository-provider/${readback.readback_id.split(":").at(-1)}-${digest.slice(7)}.json`,
    readback,
  );
}

function receiptReference(receipt) {
  const digest = receipt.integrity.content_digest;
  return artifactReference(
    `oos://receipts/repository-custody/${receipt.receipt_id.split(":").at(-1)}-${digest.slice(7)}.json`,
    receipt,
  );
}

function failureDetails({ code, message, retryable }) {
  return { code, message, retryable };
}

function decisionFailureMessage(decision) {
  const message = decision.findings
    .map((finding) => finding.summary.trim())
    .filter(Boolean)
    .join(" ");
  return message || "Repository custody readiness denied the request.";
}

function providerOperation({
  attemptCount = 0,
  command,
  completionPath = null,
  providerRepositoryId = null,
  state = "not-started",
}) {
  return {
    command,
    state,
    attempt_count: attemptCount,
    completion_path: completionPath,
    provider_repository_id: providerRepositoryId,
  };
}

function resultRecord({
  decision,
  decisionRef,
  failure = null,
  operation,
  providerReadback = null,
  receipt = null,
  request,
  status,
}) {
  return assertRepositoryCustodyWorkflowResult({
    schema_version: 1,
    workflow_id: "repository-custody",
    workflow_version: "1",
    execution_id: request.workflow.execution_id,
    request,
    status,
    replayed: false,
    retryable: failure?.retryable === true,
    decision,
    decision_ref: decisionRef,
    provider_operation: operation,
    provider_readback: providerReadback,
    provider_readback_ref: providerReadback ? readbackReference(providerReadback) : null,
    receipt,
    receipt_ref: receipt ? receiptReference(receipt) : null,
    failure,
    next_action: status === "applying"
      ? "await-provider"
      : status === "succeeded"
        ? "complete"
        : status === "failed" && failure?.retryable === true
          ? "retry-provider"
          : "request-correction",
  });
}

function custodyReceipt({
  clock,
  decisionRef,
  findings,
  outcome,
  providerReadback,
  request,
}) {
  const succeeded = outcome === "succeeded";
  const readbackRef = providerReadback ? readbackReference(providerReadback) : null;
  const after = succeeded
    ? request.action === "provision-new"
      ? "provisioned"
      : "linked"
    : "unrecorded";
  return assertRepositoryCustodyReceipt(withArtifactIntegrity({
    schema_version: 1,
    artifact_type: "repository_custody_receipt",
    receipt_id: `repository-custody-receipt:${tokenFor(request)}`,
    request_ref: {
      uri: `wgcf://requests/repository-custody/${request.request_digest.slice(7)}.json`,
      digest: request.request_digest,
    },
    decision_ref: decisionRef,
    provider_readback_ref: readbackRef,
    completed_at: clock().toISOString(),
    action: request.action,
    outcome,
    repository_identity: succeeded ? providerReadback.repository_identity : null,
    custody: {
      before: "unrecorded",
      after,
      workspace_owner_ref: request.requested_custody.workspace_owner_ref,
    },
    workflow_status: outcome,
    findings,
    downstream_handoffs: {
      workspace_intake: succeeded ? "request-available" : "not-requested",
      active_inventory: succeeded ? "separate-action-required" : "not-requested",
      delivery_catalog: succeeded ? "separate-action-required" : "not-requested",
      product_admission: succeeded ? "separate-action-required" : "not-requested",
    },
  }));
}

function validateStored(record) {
  assertStoredCustodyArtifacts(record);
  const { request, decision } = record;
  const decisionDigest = decision.integrity.content_digest;
  const readbackDigest = record.provider_readback?.integrity.content_digest;
  const receiptDigest = record.receipt?.integrity.content_digest;
  const expectedReadbackRef = record.provider_readback
    ? readbackReference(record.provider_readback)
    : null;
  const expectedReceiptRef = record.receipt ? receiptReference(record.receipt) : null;
  const terminal = ["succeeded", "denied", "failed"].includes(record.status);
  if (
    record.execution_id !== request.workflow.execution_id ||
    decision.request_ref.digest !== request.request_digest ||
    decision.action !== request.action ||
    (terminal && !record.receipt) ||
    (!terminal && record.receipt !== null) ||
    record.decision_ref?.digest !== decisionDigest ||
    (record.receipt && (
      record.receipt.request_ref.digest !== request.request_digest ||
      record.receipt.decision_ref.digest !== decisionDigest ||
      record.receipt.decision_ref.uri !== record.decision_ref?.uri ||
      record.receipt.outcome !== record.status ||
      record.receipt.workflow_status !== record.status
    )) ||
    record.receipt_ref?.digest !== receiptDigest ||
    record.receipt_ref?.uri !== expectedReceiptRef?.uri ||
    record.provider_readback_ref?.digest !== readbackDigest ||
    record.provider_readback_ref?.uri !== expectedReadbackRef?.uri ||
    record.receipt?.provider_readback_ref?.digest !== readbackDigest ||
    record.receipt?.provider_readback_ref?.uri !== expectedReadbackRef?.uri ||
    (record.status === "succeeded" && record.failure !== null) ||
    (["denied", "failed"].includes(record.status) && record.failure === null) ||
    (record.status === "applying" && record.failure !== null)
  ) {
    throw new HttpError(
      503,
      "repository_custody_state_invalid",
      "Stored repository custody state failed integrity validation.",
    );
  }
  return record;
}

// Only immutable facts from verified successful receipts belong in the list.
// Current registration and permission checks remain separate reads.
function registerRow(record) {
  const { request, decision, receipt, provider_operation: operation, provider_readback: provider } = validateStored(record);
  const creating = request.action === "provision-new";
  assertAllowedDecision(decision, request);
  if (record.status !== "succeeded" || record.retryable || record.next_action !== "complete" ||
      !receipt || !provider || operation.state !== "verified" ||
      operation.command !== (creating ? "create-provider" : "read-provider") ||
      request.target.provider !== "github" || request.target.provider_host !== "github.com" ||
      !/^[1-9][0-9]*$/.test(operation.provider_repository_id) ||
      !readbackMatches(request, provider, operation.provider_repository_id) ||
      !exactMatch(provider.credential_binding_ref, request.authority.credential_binding_ref) ||
      (creating ? provider.visibility !== request.provisioning.visibility :
        request.action !== "link-existing" || provider.applied_provisioning !== null) ||
      receipt.action !== request.action || receipt.custody.before !== "unrecorded" ||
      receipt.custody.after !== (creating ? "provisioned" : "linked") ||
      receipt.custody.workspace_owner_ref !== request.requested_custody.workspace_owner_ref ||
      !exactMatch(receipt.repository_identity, provider.repository_identity)) {
    throw new HttpError(503, "repository_custody_state_invalid", "The stored repository does not match its verified setup.");
  }
  return {
    action: request.action, request_id: request.request_id,
    workspace_owner_ref: request.requested_custody.workspace_owner_ref,
    custody_kind: request.requested_custody.custody_kind,
    description: request.provisioning?.description ?? null,
    provider_repository_id: provider.repository_identity.provider_repository_id,
    owner: provider.canonical_owner, name: provider.canonical_name, url: provider.canonical_url,
    visibility: provider.visibility, observed_at: provider.observed_at,
    completed_at: receipt.completed_at, receipt_id: receipt.receipt_id,
    workspace_intake: receipt.downstream_handoffs.workspace_intake,
    active_inventory: receipt.downstream_handoffs.active_inventory,
  };
}

function storeFailure(error) {
  if (!(error instanceof RepositoryCustodyStoreError)) throw error;
  const statusCode = error.code === "repository_custody_idempotency_conflict" ? 409 : 503;
  throw new HttpError(statusCode, error.code, error.message);
}

function exactMatch(left, right) {
  return canonicalDigest(left) === canonicalDigest(right);
}

function assertAllowedDecision(decision, request) {
  if (
    decision.outcome !== "allowed" ||
    decision.action !== request.action ||
    decision.request_ref.digest !== request.request_digest
  ) {
    throw new HttpError(
      409,
      "repository_custody_decision_mismatch",
      "WGCF did not authorize the exact repository custody request.",
    );
  }
  if (request.action === "link-existing") {
    if (
      decision.next_action !== "read-provider" ||
      decision.approved_provisioning !== null ||
      decision.resolved_identity?.provider !== request.target.provider ||
      decision.resolved_identity?.provider_repository_id !==
        request.target.provider_repository_id
    ) {
      throw new HttpError(
        409,
        "repository_custody_decision_mismatch",
        "WGCF did not authorize provider readback for the exact repository identity.",
      );
    }
    return;
  }
  const expectedProvisioning = {
    provider: request.target.provider,
    provider_host: request.target.provider_host,
    owner: request.target.owner,
    owner_scope: request.target.owner_scope,
    name: request.target.name,
    settings: request.provisioning,
  };
  if (
    decision.next_action !== "create-provider" ||
    decision.resolved_identity !== null ||
    !exactMatch(decision.approved_provisioning, expectedProvisioning)
  ) {
    throw new HttpError(
      409,
      "repository_custody_decision_mismatch",
      "WGCF did not authorize the exact provider target and provisioning settings.",
    );
  }
}

function readbackMatches(request, readback, expectedRepositoryId = null) {
  if (
    readback.request_ref.digest !== request.request_digest ||
    readback.action !== request.action ||
    readback.repository_identity.provider !== request.target.provider ||
    readback.provider_lifecycle_state !== "active" ||
    (expectedRepositoryId !== null &&
      readback.repository_identity.provider_repository_id !== expectedRepositoryId)
  ) {
    return false;
  }
  if (request.action === "link-existing") {
    return readback.repository_identity.provider_repository_id ===
      request.target.provider_repository_id;
  }
  return (
    readback.canonical_owner.toLowerCase() === request.target.owner.toLowerCase() &&
    readback.canonical_name.toLowerCase() === request.target.name.toLowerCase() &&
    readback.applied_provisioning?.owner_scope === request.target.owner_scope &&
    readback.applied_provisioning?.initialization_state === "initialized" &&
    exactMatch(readback.applied_provisioning?.settings, request.provisioning)
  );
}

function providerFailureRecord({
  clock,
  decision,
  decisionRef,
  error,
  operation,
  providerReadback = null,
  request,
}) {
  const failure = failureDetails({
    code: error?.code ?? "repository_provider_unavailable",
    message: error?.message ?? "Repository provider operation failed.",
    retryable: error?.statusCode >= 500 || Boolean(githubReadFailure(error)),
  });
  const receipt = custodyReceipt({
    clock,
    decisionRef,
    findings: [failure.message],
    outcome: "failed",
    providerReadback,
    request,
  });
  return resultRecord({
    decision,
    decisionRef,
    failure,
    operation,
    providerReadback,
    receipt,
    request,
    status: "failed",
  });
}

function noteOperatorReference(operatorId) {
  return { uri: `console://operators/${encodeURIComponent(operatorId)}`, digest: canonicalDigest({ operator_id: operatorId }) };
}

function attachmentNoteBinding(request, operatorId, note) {
  const proposalId = /^repo-request:\/\/proposal\/(idea-[1-9][0-9]*)$/.exec(request.correlation.correlation_id)?.[1];
  if (request.action !== "link-existing" || !proposalId || typeof operatorId !== "string" ||
      typeof note !== "string" || note !== note.trim() || note.length < 12 || Buffer.byteLength(note) > 4096) {
    throw new HttpError(403, "repository_attachment_note_binding_invalid", "The note does not match the approved repository attachment.");
  }
  const approval = {
    uri: `console://repository-custody/approvals/${encodeURIComponent(request.request_id)}`,
    digest: canonicalDigest({ approval_note: note, decision: "approve-link-existing", repository_request_ref: request.correlation.correlation_id,
      created_for_request: true, operator_id: operatorId, request_id: request.request_id, requested_at: request.requested_at }),
  };
  if (!exactMatch(request.operator_ref, noteOperatorReference(operatorId)) ||
      !exactMatch(request.authority.approval_ref, approval)) {
    throw new HttpError(403, "repository_attachment_note_binding_invalid", "The note does not match the approved repository attachment.");
  }
  return {
    schema_version: 1, request_id: request.request_id, request_digest: request.request_digest,
    proposal_id: proposalId, provider_repository_id: request.target.provider_repository_id,
    operator_id: operatorId, note,
  };
}

export function createRepositoryCustodyService({
  audit,
  clock = () => new Date(),
  providerClient,
  readinessClient,
  store,
}) {
  async function lookup({owner, name}) {
    if (typeof owner !== "string" || typeof name !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(owner) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) || name.toLowerCase().endsWith(".git")) {
      throw new HttpError(400, "repository_provider_lookup_invalid", "Provide valid GitHub organization and repository coordinates.");
    }
    if (typeof providerClient?.lookup !== "function") throw new HttpError(503, "repository_provider_not_configured", "Repository lookup is not available.");
    return providerClient.lookup({owner, name});
  }

  async function readMetadata({ full_name, provider_repository_id }) {
    const [owner, name] = full_name.split("/");
    return providerClient.lookup({ owner, name, providerRepositoryId: provider_repository_id });
  }

  async function project(requestId) {
    let record;
    try {
      record = store.get(requestId);
    } catch (error) {
      storeFailure(error);
    }
    if (!record) {
      throw new HttpError(
        404,
        "repository_custody_request_not_found",
        "Repository custody request was not found.",
      );
    }
    return { ...validateStored(record), replayed: true };
  }

  async function execute({ callerId, input, operatorId, attachmentNote }) {
    const request = assertRepositoryCustodyRequest(input);
    const boundNote = attachmentNote === undefined ? null : attachmentNoteBinding(request, operatorId, attachmentNote);
    if (!["link-existing", "provision-new"].includes(request.action)) {
      throw new HttpError(
        409,
        "repository_custody_action_not_active",
        "Only existing-repository linkage and connected-account repository provisioning are supported.",
      );
    }

    if (request.correlation.correlation_id.startsWith("repo-request://") &&
        (!["provision-new", "link-existing"].includes(request.action) || !/^repo-request:\/\/proposal\/idea-[1-9][0-9]*$/.test(request.correlation.correlation_id))) {
      throw new HttpError(400, "repository_custody_request_origin_invalid",
        "A repository request association requires its exact Proposal reference and an admitted create or attach action.");
    }
    try {
      return await store.transact(request.request_id, async ({ current, put, putAttachmentNote }) => {
        if (current?.request?.request_digest !== undefined &&
            current.request.request_digest !== request.request_digest) {
          throw new HttpError(
            409,
            "repository_custody_idempotency_conflict",
            "Repository custody request id is already bound to different content.",
          );
        }
        const existing = current ? validateStored(current) : null;
        if (existing && existing.status !== "applying" && existing.retryable !== true) {
          return { ...existing, replayed: true };
        }
        if (!/^repo:[a-z0-9][a-z0-9._-]*$/.test(request.requested_custody.workspace_owner_ref)) {
          throw new HttpError(400, "repository_workspace_reference_invalid",
            "Use repo: followed by lowercase letters, numbers, dots, hyphens or underscores.");
        }

        const authority = repositoryCustodyAuthority();
        if (
          request.authority.policy_profile_ref.uri !== authority.uri ||
          request.authority.policy_profile_ref.digest !== authority.digest
        ) {
          throw new HttpError(
            409,
            "repository_custody_policy_stale",
            "Repository custody request is not bound to the current authority.",
          );
        }

        // Corrections preserve the old terminal result. The existing causation
        // binding admits only completion of this exact failed creation, never
        // adoption of a repository that merely happens to share its name.
        let predecessor = null;
        if (request.action === "provision-new" && request.correlation.causation_id) {
          const retained = store.get(request.correlation.causation_id);
          predecessor = retained ? validateStored(retained) : null;
          if (
            request.correlation.causation_id === request.request_id ||
            !predecessor || predecessor.status !== "failed" || predecessor.retryable ||
            predecessor.request.action !== "provision-new" ||
            predecessor.provider_operation.command !== "create-provider" ||
            predecessor.provider_operation.attempt_count < 1 ||
            !predecessor.provider_operation.provider_repository_id ||
            !["provider-acknowledged", "recovery-required"].includes(predecessor.provider_operation.state) ||
            (predecessor.provider_readback &&
              predecessor.provider_operation.provider_repository_id !==
                predecessor.provider_readback.repository_identity.provider_repository_id) ||
            ((predecessor.request.correlation.correlation_id.startsWith("repo-request://") ||
              request.correlation.correlation_id.startsWith("repo-request://")) &&
              predecessor.request.correlation.correlation_id !== request.correlation.correlation_id) ||
            !exactMatch(predecessor.request.target, request.target) ||
            !exactMatch(predecessor.request.provisioning, request.provisioning) ||
            !exactMatch(predecessor.request.requested_custody, request.requested_custody) ||
            !exactMatch(predecessor.request.operator_ref, request.operator_ref) ||
            predecessor.request.authority.credential_binding_ref.uri !==
              request.authority.credential_binding_ref.uri
          ) {
            throw new HttpError(409, "repository_custody_correction_invalid",
              "Provisioning correction requires the exact retained failed creation and unchanged reviewed intent.");
          }
        }

        const readiness = await readinessClient.evaluate(request);
        let record;
        if (readiness.decision.outcome !== "allowed") {
          const message = decisionFailureMessage(readiness.decision);
          const failure = failureDetails({
            code: "repository_custody_denied",
            message,
            retryable: false,
          });
          const receipt = custodyReceipt({
            clock,
            decisionRef: readiness.decisionRef,
            findings: [message],
            outcome: "denied",
            providerReadback: null,
            request,
          });
          record = resultRecord({
            decision: readiness.decision,
            decisionRef: readiness.decisionRef,
            failure,
            operation: existing?.provider_operation ?? providerOperation({
              command: request.action === "provision-new"
                ? "create-provider"
                : "read-provider",
            }),
            receipt,
            request,
            status: "denied",
          });
        } else {
          assertAllowedDecision(readiness.decision, request);
          record = request.action === "provision-new"
            ? await provision({
                clock,
                decision: readiness.decision,
                decisionRef: readiness.decisionRef,
                existing,
                predecessor,
                providerClient,
                put,
                request,
              })
            : await linkExisting({
                retainNote: boundNote ? () => putAttachmentNote(boundNote) : undefined,
                clock,
                decision: readiness.decision,
                decisionRef: readiness.decisionRef,
                existing,
                providerClient,
                put,
                request,
              });
        }

        const persisted = put(record, { replaceMutable: true });
        audit?.emit({
          actor: callerId,
          correlation_id: request.correlation.correlation_id,
          event_type: "repository.custody.workflow.completed",
          outcome: persisted.status,
          request_id: request.request_id,
          repository_identity:
            persisted.provider_readback?.repository_identity.provider_repository_id ??
            request.target.provider_repository_id,
          receipt_ref: persisted.receipt_ref?.uri,
        });
        return validateStored(persisted);
      });
    } catch (error) {
      storeFailure(error);
    }
  }

  return {
    execute,
    lookup,
    readMetadata,
    connections() { return providerClient.connections?.() ?? {schema_version: 1, default_connection_id: null, connections: []}; },
    project,
    async attachmentNote({ requestId, proposalId, providerRepositoryId, operatorId }) {
      const unavailable = () => new HttpError(404, "repository_attachment_note_not_found", "No original attachment note is available for this selection.");
      const result = await project(requestId);
      if (result.status !== "succeeded" || result.request.action !== "link-existing" ||
          result.request.correlation.correlation_id !== `repo-request://proposal/${proposalId}` ||
          result.provider_readback?.repository_identity.provider_repository_id !== providerRepositoryId ||
          !exactMatch(result.request.operator_ref, noteOperatorReference(operatorId))) {
        throw unavailable();
      }
      let retained;
      try { retained = store.getAttachmentNote(requestId); }
      catch (error) { storeFailure(error); }
      if (!retained) throw unavailable();
      const expected = attachmentNoteBinding(result.request, operatorId, retained.note);
      if (!exactMatch(retained, expected)) throw unavailable();
      return { schema_version: 1, request_id: requestId, proposal_id: proposalId, provider_repository_id: providerRepositoryId, note: retained.note };
    },
    async list({ cursor = null, limit = 25, ...selection } = {}) {
      try {
        if (selection.view === "register-rows") {
          if (selection.callerId !== "governance-operations-console") {
            throw new HttpError(403, "repository_register_forbidden", "Use the Console to read this register.");
          }
          if (selection.providerRepositoryId !== undefined || selection.proposalId !== undefined) {
            throw new HttpError(400, "repository_custody_page_invalid", "The repository register cannot select request history.");
          }
          const page = store.list({cursor, limit, view:"register"}, registerRow);
          return {schema_version: 1, view: "register-rows", records: page.records, next_cursor: page.next_cursor};
        }
        const page = store.list({ cursor, limit, ...selection });
        return {
          schema_version: 1,
          records: page.records.map((record) => ({ ...validateStored(record), replayed: true })),
          next_cursor: page.next_cursor,
        };
      } catch (error) {
        if (error?.code === "repository_custody_page_invalid") {
          throw new HttpError(400, error.code, error.message);
        }
        storeFailure(error);
      }
    },
  };
}

async function linkExisting({
  clock,
  decision,
  decisionRef,
  existing,
  providerClient,
  put,
  request,
  retainNote,
}) {
  const attemptCount = (existing?.provider_operation.attempt_count ?? 0) + 1;
  const operation = providerOperation({
    attemptCount,
    command: "read-provider",
    providerRepositoryId: request.target.provider_repository_id,
    state: "command-issued",
  });
  put(resultRecord({
    decision,
    decisionRef,
    operation,
    request,
    status: "applying",
  }), { replaceMutable: existing !== null });
  retainNote?.();

  let readback;
  try {
    readback = await providerClient.read(request);
  } catch (error) {
    return providerFailureRecord({
      clock,
      decision,
      decisionRef,
      error,
      operation: {
        ...operation,
        state: error?.statusCode >= 500 || githubReadFailure(error) ? "recovery-required" : "command-issued",
      },
      request,
    });
  }
  if (!readbackMatches(request, readback)) {
    return providerFailureRecord({
      clock,
      decision,
      decisionRef,
      error: new HttpError(
        409,
        "repository_provider_readback_stale",
        "Provider readback is stale, unavailable, or mismatched.",
      ),
      operation: {
        ...operation,
        provider_repository_id: readback.repository_identity.provider_repository_id,
        state: "provider-acknowledged",
      },
      providerReadback: readback,
      request,
    });
  }
  const receipt = custodyReceipt({
    clock,
    decisionRef,
    findings: [
      "WGCF readiness allowed the exact request.",
      "Provider readback matched the immutable repository identity.",
      "Repository custody was linked without downstream admission mutation.",
    ],
    outcome: "succeeded",
    providerReadback: readback,
    request,
  });
  return resultRecord({
    decision,
    decisionRef,
    operation: {
      ...operation,
      completion_path: "read-existing",
      state: "verified",
    },
    providerReadback: readback,
    receipt,
    request,
    status: "succeeded",
  });
}

async function provision({
  clock,
  decision,
  decisionRef,
  existing,
  predecessor,
  providerClient,
  put,
  request,
}) {
  const recovery = existing ?? predecessor;
  let operation = providerOperation({
    attemptCount: recovery?.provider_operation.attempt_count ?? 0,
    command: "create-provider",
    providerRepositoryId: recovery?.provider_operation.provider_repository_id ?? null,
    state: recovery ? "recovery-required" : "not-started",
  });

  if (recovery) {
    put(resultRecord({
      decision,
      decisionRef,
      operation,
      request,
      status: "applying",
    }), { replaceMutable: true });
    let recovered = null;
    try {
      recovered = operation.provider_repository_id
        ? await providerClient.read(request, {
            providerRepositoryId: operation.provider_repository_id,
          })
        : await providerClient.find(request);
      if (recovered) {
        recovered = await completeApprovedBaseline({
          decision, operation, providerClient, readback: recovered, request,
        });
        if (!readbackMatches(request, recovered, operation.provider_repository_id)) {
          return providerFailureRecord({
            clock,
            decision,
            decisionRef,
            error: new HttpError(
              409,
              "repository_provider_readback_stale",
              "Recovered provider truth does not match the approved provisioning settings.",
            ),
            operation: {
              ...operation,
              state: operation.provider_repository_id ? "provider-acknowledged" : "recovery-required",
            },
            providerReadback: recovered,
            request,
          });
        }
        return successfulProvision({
          clock,
          decision,
          decisionRef,
          operation: {
            ...operation,
            completion_path: "recovered",
            provider_repository_id: recovered.repository_identity.provider_repository_id,
            state: "verified",
          },
          readback: recovered,
          request,
        });
      }
      if (operation.provider_repository_id || predecessor) {
        throw new HttpError(409, "repository_provider_identity_mismatch",
          "The acknowledged provisioning repository could not be recovered; creation will not be repeated.");
      }
    } catch (error) {
      return providerFailureRecord({
        clock,
        decision,
        decisionRef,
        error,
        operation,
        providerReadback: recovered,
        request,
      });
    }
  } else {
    try {
      const collision = await providerClient.find(request);
      if (collision) {
        return providerFailureRecord({
          clock,
          decision,
          decisionRef,
          error: new HttpError(
            409,
            "repository_provider_name_conflict",
            "The approved organization and repository name already resolve to provider state.",
          ),
          operation: {
            ...operation,
            provider_repository_id: collision.repository_identity.provider_repository_id,
          },
          providerReadback: collision,
          request,
        });
      }
    } catch (error) {
      return providerFailureRecord({
        clock,
        decision,
        decisionRef,
        error,
        operation,
        request,
      });
    }
  }

  operation = {
    ...operation,
    attempt_count: operation.attempt_count + 1,
    state: "command-issued",
  };
  put(resultRecord({
    decision,
    decisionRef,
    operation,
    request,
    status: "applying",
  }), { replaceMutable: existing !== null });

  let acknowledgement;
  try {
    acknowledgement = await providerClient.create(request, decision.approved_provisioning);
  } catch (error) {
    return providerFailureRecord({
      clock,
      decision,
      decisionRef,
      error,
      operation: {
        ...operation,
        state: error?.statusCode >= 500 || githubReadFailure(error) ? "recovery-required" : "command-issued",
      },
      request,
    });
  }

  operation = {
    ...operation,
    provider_repository_id: acknowledgement.providerRepositoryId,
    state: "provider-acknowledged",
  };
  put(resultRecord({
    decision,
    decisionRef,
    operation,
    request,
    status: "applying",
  }), { replaceMutable: true });

  let readback;
  try {
    readback = await providerClient.read(request, {
      providerRepositoryId: acknowledgement.providerRepositoryId,
    });
    readback = await completeApprovedBaseline({
      decision, operation, providerClient, readback, request,
    });
  } catch (error) {
    return providerFailureRecord({
      clock,
      decision,
      decisionRef,
      error,
      operation: {
        ...operation,
        state: error?.statusCode >= 500 || githubReadFailure(error) ? "recovery-required" : "provider-acknowledged",
      },
      providerReadback: readback ?? null,
      request,
    });
  }
  if (!readbackMatches(request, readback, operation.provider_repository_id)) {
    return providerFailureRecord({
      clock,
      decision,
      decisionRef,
      error: new HttpError(
        409,
        "repository_provider_readback_stale",
        "Provider readback does not match the approved provisioning settings.",
      ),
      operation,
      providerReadback: readback,
      request,
    });
  }
  return successfulProvision({
    clock,
    decision,
    decisionRef,
    operation: {
      ...operation,
      completion_path: "created",
      state: "verified",
    },
    readback,
    request,
  });
}

async function completeApprovedBaseline({ decision, operation, providerClient, readback, request }) {
  if (readbackMatches(request, readback, operation.provider_repository_id)) return readback;
  // Only an acknowledged create may finish its own mutable settings. Name
  // collisions and unknown-acknowledgement coordinate recovery stay read-only.
  if (
    !operation.provider_repository_id ||
    readback.repository_identity.provider_repository_id !== operation.provider_repository_id ||
    readback.repository_identity.provider !== request.target.provider ||
    readback.request_ref.digest !== request.request_digest ||
    readback.action !== request.action ||
    readback.provider_lifecycle_state !== "active" ||
    readback.canonical_owner.toLowerCase() !== request.target.owner.toLowerCase() ||
    readback.canonical_name.toLowerCase() !== request.target.name.toLowerCase() ||
    readback.applied_provisioning?.initialization_state !== "initialized"
  ) return readback;
  await providerClient.applyApprovedSettings(request, decision.approved_provisioning, readback);
  return providerClient.read(request, { providerRepositoryId: operation.provider_repository_id });
}

function successfulProvision({ clock, decision, decisionRef, operation, readback, request }) {
  const receipt = custodyReceipt({
    clock,
    decisionRef,
    findings: [
      "WGCF readiness allowed the exact organization and baseline settings.",
      "The provider repository exists once with immutable identity and current readback.",
      "Applied initialization, visibility, feature, and merge settings match the decision.",
      "Repository custody was provisioned without downstream admission mutation.",
    ],
    outcome: "succeeded",
    providerReadback: readback,
    request,
  });
  return resultRecord({
    decision,
    decisionRef,
    operation,
    providerReadback: readback,
    receipt,
    request,
    status: "succeeded",
  });
}
