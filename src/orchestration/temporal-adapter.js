import {
  Client,
  Connection,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  WithStartWorkflowOperation,
} from "@temporalio/client";

import {
  CONTROLLED_PROOF_CONTROL_SIGNAL,
  CONTROLLED_PROOF_PROJECTION_QUERY,
  CONTROLLED_PROOF_RUN_BINDING_MEMO_KEY,
  CONTROLLED_PROOF_WORKFLOW_TYPE,
  GENERATION_START_REGISTRY_CAPACITY_FAILURE_TYPE,
  GENERATION_START_REGISTRY_MAX_REGISTRATIONS,
  GENERATION_START_REGISTRY_REGISTER_UPDATE,
  GENERATION_START_REGISTRY_WORKFLOW_TYPE,
  RUN_BINDING_MEMO_KEY,
  RUN_CONTROL_SIGNAL,
  RUN_PROJECTION_QUERY,
  VALIDATION_READINESS_WORKFLOW_TYPE,
  generationStartRegistryTaskQueueFor,
  generationStartRegistryWorkflowIdFor,
  validationReadinessWorkflowQueueFor,
} from "./constants.js";
import {
  controlledProofRunBindingMismatches,
  controlledProofRunIdFor,
  controlledProofWorkflowInputFor,
  normalizeControlledProofRunBindings,
  normalizeControlledProofRunId,
  toControlledProofRunBindings,
} from "./controlled-proof-contracts.js";
import { createControlledProofOwnerReceipt } from "./controlled-proof-evidence.js";
import { assertControlledProofRunProjection } from "./controlled-proof-run-projection.js";
import {
  assertRunProjection,
  normalizeTemporalRunBindings,
  normalizeValidationReadinessRunId,
  toTemporalRunBindings,
  toTemporalWorkflowInput,
  validationReadinessRunIdFor,
} from "./contracts.js";
import {
  generationStartRegistrationFor,
  generationStartRegistrationUpdateIdFor,
  generationStartRegistryInputFor,
} from "./generation-start-registry.js";

export class OrchestrationGenerationCapacityExhaustedError extends Error {
  constructor(activationEvidenceDigest, { cause } = {}) {
    super(
      "The active orchestration generation has reached its bounded start capacity.",
      { cause },
    );
    this.name = "OrchestrationGenerationCapacityExhaustedError";
    this.activationEvidenceDigest = activationEvidenceDigest;
    this.maximumRegistrationCount =
      GENERATION_START_REGISTRY_MAX_REGISTRATIONS;
  }
}

export class OrchestrationRunNotFoundError extends Error {
  constructor(runId, { cause } = {}) {
    super("The durable orchestration run does not exist or is no longer retained.", {
      cause,
    });
    this.name = "OrchestrationRunNotFoundError";
    this.runId = runId;
  }
}

export class OrchestrationRunBindingUnverifiedError extends Error {
  constructor(runId, { cause } = {}) {
    super("The retained durable run binding could not be verified.", { cause });
    this.name = "OrchestrationRunBindingUnverifiedError";
    this.runId = runId;
  }
}

export class ControlledProofRunBindingUnverifiedError extends Error {
  constructor(runId, { cause } = {}) {
    super("The retained controlled proof run binding could not be verified.", {
      cause,
    });
    this.name = "ControlledProofRunBindingUnverifiedError";
    this.runId = runId;
  }
}

export class OrchestrationControlNotAppliedError extends Error {
  constructor(runId, control, projection, { cause } = {}) {
    super(
      "The durable orchestration control was not retained before the run state changed.",
      { cause },
    );
    this.name = "OrchestrationControlNotAppliedError";
    this.runId = runId;
    this.action = control.action;
    this.projection = projection;
  }
}

export class OrchestrationControlIdempotencyConflictError extends Error {
  constructor(runId, control, projection, mismatchedFields, { cause } = {}) {
    super(
      "The durable orchestration control keys identify a different immutable control binding.",
      { cause },
    );
    this.name = "OrchestrationControlIdempotencyConflictError";
    this.runId = runId;
    this.action = control.action;
    this.projection = projection;
    this.mismatchedFields = mismatchedFields;
  }
}

// Visibility timestamps are protobuf seconds plus nanos. Compare whole
// seconds conservatively. Unknown timestamps and boundary ties require reads.
function activitySecond(value) {
  if (value?.seconds == null || (value.nanos != null &&
      (!Number.isInteger(value.nanos) || value.nanos < 0 || value.nanos >= 1_000_000_000))) return NaN;
  // Protobuf may return seconds as a number, decimal string or Long.
  const raw = value.seconds;
  if (!["number", "string", "bigint"].includes(typeof raw) &&
      !(typeof raw === "object" && typeof raw.toNumber === "function")) return NaN;
  if (!/^[0-9]{1,12}$/.test(String(raw))) return NaN;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253402300800
    ? seconds * 1000 : NaN;
}

function outsideActivityWindow(execution, floor, end, before) {
  if (execution.status !== 2) return false;
  const started = activitySecond(execution.startTime);
  const closed = activitySecond(execution.closeTime);
  if (started > closed) return false;
  return closed + 1000 <= floor || started >= end || started > before;
}

export function createTemporalAdapter({ config, clientFactory } = {}) {
  let clientPromise = null;
  // Closed Temporal executions have immutable results. Revalidate membership
  // through visibility on every request and never reuse an active projection.
  const retained = new Map();
  const pending = new Map();
  let retainedBytes = 0;
  const maxBytes = 16 * 1024 * 1024;

  // Keep only fields used by the activity projector. A full sequential sweep
  // must not evict each next hit when more runs exist than fit in memory.
  async function activityRun(client, workflowId, runId, status) {
    const key = JSON.stringify([workflowId, runId]);
    if (retained.has(key)) return JSON.parse(retained.get(key));
    if (!pending.has(key)) {
      const read = readRetainedProjection(client.workflow.getHandle(workflowId, runId), status)
        .then(run => {
          const value = JSON.stringify({
            run_id: run.run_id, last_projected_at: run.last_projected_at,
            definition_id: run.definition_id, definition_version: run.definition_version,
            correlation_ref: run.correlation_ref, causation_ref: run.causation_ref,
            events: run.events.map(({ event_id, occurred_at, summary, state, node_id }) =>
              ({ event_id, occurred_at, summary, state, node_id })),
            controls: run.controls?.map(({ recorded_at, action, operator_id }) => ({ recorded_at, action, operator_id })),
            artifact_refs: run.artifact_refs,
            receipt_refs: run.receipt_refs?.map(({ receipt_id }) => ({ receipt_id })),
            aggregate_receipt: run.aggregate_receipt && { receipt_id: run.aggregate_receipt.receipt_id },
            control_availability: run.control_availability?.filter(item => item.available)
              .map(({ action, authority }) => ({ available: true, action, authority })),
          });
          const cost = Buffer.byteLength(key) + Buffer.byteLength(value);
          if (retainedBytes + cost <= maxBytes) {
            retained.set(key, value);
            retainedBytes += cost;
          }
          return value;
        }).finally(() => pending.delete(key));
      pending.set(key, read);
    }
    return JSON.parse(await pending.get(key));
  }

  async function getClient() {
    if (!clientPromise) {
      clientPromise = Promise.resolve().then(() =>
        (clientFactory ?? defaultClientFactory)(config),
      );
    }
    const pending = clientPromise;
    try {
      return await pending;
    } catch (error) {
      if (clientPromise === pending) {
        clientPromise = null;
      }
      throw error;
    }
  }

  return {
    async startRun(request, { activationEvidenceDigest }) {
      const client = await getClient();
      const workflowId = workflowIdFor(request);
      const taskQueue = validationReadinessWorkflowQueueFor(
        activationEvidenceDigest,
      );
      const workflowInput = toTemporalWorkflowInput(request, {
        activationEvidenceDigest,
        workflowTaskQueue: taskQueue,
      });
      const runBindings = toTemporalRunBindings(
        request,
        activationEvidenceDigest,
      );
      await registerGenerationStart(client, {
        activationEvidenceDigest,
        workflowId,
      });
      let handle;
      let duplicate = false;
      try {
        handle = await client.workflow.start(
          VALIDATION_READINESS_WORKFLOW_TYPE,
          {
            args: [workflowInput],
            taskQueue,
            workflowId,
            workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
            workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
            memo: {
              [RUN_BINDING_MEMO_KEY]: runBindings,
            },
          },
        );
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
          throw error;
        }
        duplicate = true;
        handle = client.workflow.getHandle(workflowId);
      }

      if (!duplicate) {
        return {
          duplicate: false,
          runId: workflowId,
          bindings: runBindings,
          projection: null,
        };
      }

      const description = await handle.describe();
      let bindings;
      try {
        bindings = normalizeTemporalRunBindings(
          description.memo?.[RUN_BINDING_MEMO_KEY],
        );
      } catch (error) {
        throw new OrchestrationRunBindingUnverifiedError(workflowId, {
          cause: error,
        });
      }
      return {
        duplicate: true,
        runId: workflowId,
        bindings,
        projection:
          description.status.name === "RUNNING"
            ? null
            : assertRunProjection(await handle.result()),
      };
    },

    async getRun(runId) {
      const workflowId = normalizeValidationReadinessRunId(runId);
      const client = await getClient();
      try {
        return await readRetainedProjection(
          client.workflow.getHandle(workflowId),
        );
      } catch (error) {
        throwRunNotFound(error, workflowId);
      }
    },

    async listRunPage({
      limit = 25, cursor = null, activityStart, activityEnd, activityBefore, activityDeadline,
      selectActivityBatch, activity = false,
    } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > (activity ? 100 : 25) || cursor !== null &&
          (typeof cursor !== "string" || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor))) {
        throw new TypeError("Invalid orchestration page selection.");
      }
      const client = await getClient();
      const page = await client.workflow.workflowService.listWorkflowExecutions({
        namespace: config.namespace,
        query: `WorkflowType = '${VALIDATION_READINESS_WORKFLOW_TYPE}'`,
        pageSize: limit,
        ...(cursor ? { nextPageToken: Buffer.from(cursor, "base64url") } : {}),
      });
      if (!Array.isArray(page.executions) || page.executions.length > limit) throw new Error("Invalid Temporal run page.");
      const runs = [];
      const statuses = { 1:"RUNNING", 2:"COMPLETED", 3:"FAILED", 4:"CANCELED", 5:"TERMINATED", 6:"CONTINUED_AS_NEW", 7:"TIMED_OUT" };
      let floor = Date.parse(activityStart);
      const end = Date.parse(activityEnd), before = Date.parse(activityBefore);
      // The run register always reads the requested rows. Only the internal
      // event reader has an event window and an independent read deadline.
      const read = async (execution) => {
        if (!execution.execution?.workflowId || !execution.execution.runId) throw new Error("Invalid Temporal run identity.");
        const { workflowId, runId } = execution.execution;
        const closed = activity && execution.status >= 2 && execution.status <= 7;
        if (activity && outsideActivityWindow(execution, floor, end, before)) return null;
        if (closed) return activityRun(client, workflowId, runId, statuses[execution.status]);
        return readRetainedProjection(client.workflow.getHandle(workflowId, runId), statuses[execution.status]);
      };
      const width = activity ? 3 : 1;
      for (let i = 0; i < page.executions.length; i += width) {
        if (activity && Date.now() >= activityDeadline) {
          return { runs, inspected: i, next_cursor: null, truncated: true };
        }
        const group = await Promise.all(page.executions.slice(i, i + width).map(read));
        const projected = group.filter(Boolean);
        if (activity && selectActivityBatch && projected.length) {
          const nextFloor = Date.parse(selectActivityBatch(projected));
          if (Number.isFinite(nextFloor)) floor = nextFloor;
        } else {
          runs.push(...projected);
        }
      }
      const next = page.nextPageToken?.length ? Buffer.from(page.nextPageToken).toString("base64url") : null;
      if (next && (next === cursor || next.length > 4096)) throw new Error("Temporal continuation did not advance or exceeded its read budget.");
      return { runs, next_cursor: next, ...(activity ? { inspected: page.executions.length } : {}) };
    },

    async listRuns({ limit = 50 } = {}) {
      const client = await getClient();
      const projections = [];
      const executions = client.workflow.list({
        query: `WorkflowType = '${VALIDATION_READINESS_WORKFLOW_TYPE}'`,
      });

      for await (const execution of executions) {
        if (projections.length >= limit) {
          break;
        }
        const handle = client.workflow.getHandle(
          execution.workflowId,
          execution.runId,
        );
        projections.push(
          await readRetainedProjection(handle, execution.status?.name),
        );
      }
      return projections;
    },

    async controlRun(runId, control) {
      const workflowId = normalizeValidationReadinessRunId(runId);
      const client = await getClient();
      const handle = client.workflow.getHandle(workflowId);
      let signalError = null;
      try {
        await handle.signal(RUN_CONTROL_SIGNAL, control);
      } catch (error) {
        signalError = error;
      }

      let projection;
      try {
        projection = await readRetainedProjection(handle);
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) {
          throw new OrchestrationRunNotFoundError(workflowId, {
            cause: error,
          });
        }
        throw signalError ?? error;
      }

      const controlOutcome = retainedControlOutcome(projection, control);
      if (controlOutcome.status === "matched") {
        return projection;
      }
      if (controlOutcome.status === "conflict") {
        throw new OrchestrationControlIdempotencyConflictError(
          workflowId,
          control,
          projection,
          controlOutcome.mismatchedFields,
          signalError ? { cause: signalError } : {},
        );
      }
      throw new OrchestrationControlNotAppliedError(
        workflowId,
        control,
        projection,
        signalError ? { cause: signalError } : {},
      );
    },

    async startControlledProofRun(
      contextRecord,
      execution,
    ) {
      const client = await getClient();
      const workflowInput = controlledProofWorkflowInputFor(
        contextRecord.context,
        execution,
      );
      const workflowId = controlledProofRunIdFor(execution);
      const runBindings = toControlledProofRunBindings(workflowInput);
      let handle;
      let duplicate = false;
      try {
        handle = await client.workflow.start(CONTROLLED_PROOF_WORKFLOW_TYPE, {
          args: [workflowInput],
          taskQueue: workflowInput.workflow_task_queue,
          workflowId,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          memo: {
            [CONTROLLED_PROOF_RUN_BINDING_MEMO_KEY]: runBindings,
          },
        });
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
          throw error;
        }
        duplicate = true;
        handle = client.workflow.getHandle(workflowId);
      }

      if (!duplicate) {
        return {
          bindings: runBindings,
          duplicate: false,
          ownerReceipt: null,
          projection: null,
          runId: workflowId,
        };
      }

      const description = await handle.describe();
      let bindings;
      try {
        bindings = normalizeControlledProofRunBindings(
          description.memo?.[CONTROLLED_PROOF_RUN_BINDING_MEMO_KEY],
        );
      } catch (error) {
        throw new ControlledProofRunBindingUnverifiedError(workflowId, {
          cause: error,
        });
      }
      const projection =
        description.status.name === "RUNNING"
          ? null
          : assertControlledProofRunProjection(await handle.result());
      return {
        bindings,
        duplicate: true,
        ...controlledProofTerminalResult(contextRecord, projection),
        runId: workflowId,
      };
    },

    async getControlledProofRun(runId, contextRecord, execution) {
      const workflowId = normalizeControlledProofRunId(runId);
      const client = await getClient();
      try {
        const handle = client.workflow.getHandle(workflowId);
        const description = await handle.describe();
        assertRetainedControlledProofBinding(
          workflowId,
          description,
          contextRecord,
          execution,
        );
        const projection = await readRetainedControlledProofProjection(
          handle,
          description.status.name,
        );
        return {
          runId: workflowId,
          ...controlledProofTerminalResult(contextRecord, projection),
        };
      } catch (error) {
        throwRunNotFound(error, workflowId);
      }
    },

    async controlControlledProofRun(
      runId,
      controlEnvelope,
      contextRecord,
      execution,
    ) {
      const workflowId = normalizeControlledProofRunId(runId);
      const client = await getClient();
      const handle = client.workflow.getHandle(workflowId);
      try {
        const description = await handle.describe();
        assertRetainedControlledProofBinding(
          workflowId,
          description,
          contextRecord,
          execution,
        );
      } catch (error) {
        throwRunNotFound(error, workflowId);
      }
      let signalError = null;
      try {
        await handle.signal(CONTROLLED_PROOF_CONTROL_SIGNAL, controlEnvelope);
      } catch (error) {
        signalError = error;
      }

      let projection;
      try {
        projection = await readRetainedControlledProofProjection(handle);
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) {
          throw new OrchestrationRunNotFoundError(workflowId, { cause: error });
        }
        throw signalError ?? error;
      }

      const controlOutcome = retainedControlOutcome(
        projection,
        controlEnvelope.control,
        controlEnvelope.scenario_evidence,
      );
      if (controlOutcome.status === "conflict") {
        throw new OrchestrationControlIdempotencyConflictError(
          workflowId,
          controlEnvelope.control,
          projection,
          controlOutcome.mismatchedFields,
          signalError ? { cause: signalError } : {},
        );
      }
      if (controlOutcome.status !== "matched") {
        throw new OrchestrationControlNotAppliedError(
          workflowId,
          controlEnvelope.control,
          projection,
          signalError ? { cause: signalError } : {},
        );
      }
      return {
        runId: workflowId,
        ...controlledProofTerminalResult(contextRecord, projection),
      };
    },
  };
}

async function registerGenerationStart(
  client,
  { activationEvidenceDigest, workflowId },
) {
  const registry = generationStartRegistryInputFor(
    activationEvidenceDigest,
  );
  const startWorkflowOperation = new WithStartWorkflowOperation(
    GENERATION_START_REGISTRY_WORKFLOW_TYPE,
    {
      args: [registry],
      taskQueue: generationStartRegistryTaskQueueFor(
        activationEvidenceDigest,
      ),
      workflowId: generationStartRegistryWorkflowIdFor(
        activationEvidenceDigest,
      ),
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    },
  );
  let registrationStatus;
  try {
    registrationStatus = await client.workflow.executeUpdateWithStart(
      GENERATION_START_REGISTRY_REGISTER_UPDATE,
      {
        args: [
          generationStartRegistrationFor(
            activationEvidenceDigest,
            workflowId,
          ),
        ],
        startWorkflowOperation,
        updateId: generationStartRegistrationUpdateIdFor(
          activationEvidenceDigest,
          workflowId,
        ),
      },
    );
  } catch (error) {
    if (
      errorHasTemporalFailureType(
        error,
        GENERATION_START_REGISTRY_CAPACITY_FAILURE_TYPE,
      )
    ) {
      throw new OrchestrationGenerationCapacityExhaustedError(
        activationEvidenceDigest,
        { cause: error },
      );
    }
    throw error;
  }
  if (registrationStatus !== "registered") {
    throw new Error(
      `The activation generation did not admit the workflow start: ${registrationStatus}.`,
    );
  }
}

function errorHasTemporalFailureType(error, expectedType) {
  let current = error;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (current.type === expectedType) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

async function defaultClientFactory(config) {
  const connection = await Connection.connect({
    address: config.address,
  });
  return new Client({
    connection,
    namespace: config.namespace,
    identity: config.identity,
  });
}

async function readRetainedProjection(handle, knownStatusName) {
  const statusName = knownStatusName ?? (await handle.describe()).status.name;
  if (statusName !== "RUNNING") {
    return assertRunProjection(await handle.result());
  }

  try {
    return assertRunProjection(await handle.query(RUN_PROJECTION_QUERY));
  } catch (queryError) {
    const currentStatusName = (await handle.describe()).status.name;
    if (currentStatusName !== "RUNNING") {
      return assertRunProjection(await handle.result());
    }
    throw queryError;
  }
}

async function readRetainedControlledProofProjection(handle, knownStatusName) {
  const statusName = knownStatusName ?? (await handle.describe()).status.name;
  if (statusName !== "RUNNING") {
    return assertControlledProofRunProjection(await handle.result());
  }
  try {
    return assertControlledProofRunProjection(
      await handle.query(CONTROLLED_PROOF_PROJECTION_QUERY),
    );
  } catch (queryError) {
    const currentStatusName = (await handle.describe()).status.name;
    if (currentStatusName !== "RUNNING") {
      return assertControlledProofRunProjection(await handle.result());
    }
    throw queryError;
  }
}

function controlledProofTerminalResult(contextRecord, projection) {
  try {
    return {
      projection,
      ownerReceipt:
        projection?.completed_at === null || projection === null
          ? null
          : createControlledProofOwnerReceipt({
              context: contextRecord.context,
              contextDigest: contextRecord.contextDigest,
              projection,
            }),
    };
  } catch (error) {
    throw new ControlledProofRunBindingUnverifiedError(
      projection?.run_id ?? "controlled-proof-run",
      { cause: error },
    );
  }
}

function assertRetainedControlledProofBinding(
  runId,
  description,
  contextRecord,
  execution,
) {
  try {
    const bindings = normalizeControlledProofRunBindings(
      description.memo?.[CONTROLLED_PROOF_RUN_BINDING_MEMO_KEY],
    );
    const workflowInput = controlledProofWorkflowInputFor(
      contextRecord.context,
      execution,
    );
    if (controlledProofRunBindingMismatches(bindings, workflowInput).length > 0) {
      throw new TypeError(
        "The retained controlled proof memo does not match the mounted execution context.",
      );
    }
  } catch (error) {
    throw new ControlledProofRunBindingUnverifiedError(runId, { cause: error });
  }
}

function workflowIdFor(request) {
  return validationReadinessRunIdFor(request);
}

function throwRunNotFound(error, runId) {
  if (error instanceof WorkflowNotFoundError) {
    throw new OrchestrationRunNotFoundError(runId, { cause: error });
  }
  throw error;
}

const IMMUTABLE_CONTROL_FIELDS = Object.freeze([
  "schema_version",
  "control_id",
  "action",
  "operator_id",
  "reason_ref",
  "idempotency_key",
]);

function retainedControlOutcome(
  projection,
  control,
  scenarioEvidence = undefined,
) {
  const exact = projection.controls.find((entry) =>
    IMMUTABLE_CONTROL_FIELDS.every((field) => entry[field] === control[field]),
  );
  if (exact) {
    if (
      scenarioEvidence !== undefined &&
      !retainedScenarioEvidenceMatches(
        projection.scenario_evidence,
        scenarioEvidence,
        control,
      )
    ) {
      return { status: "conflict", mismatchedFields: ["scenario_evidence"] };
    }
    return { status: "matched" };
  }

  const conflicting =
    projection.controls.find(
      (entry) => entry.control_id === control.control_id,
    ) ??
    projection.controls.find(
      (entry) => entry.idempotency_key === control.idempotency_key,
    );
  if (!conflicting) {
    return { status: "absent" };
  }

  return {
    status: "conflict",
    mismatchedFields: IMMUTABLE_CONTROL_FIELDS.filter(
      (field) => conflicting[field] !== control[field],
    ),
  };
}

function retainedScenarioEvidenceMatches(actual, expected, control) {
  if (expected === null) return actual === null;
  if (
    actual === null ||
    actual.control_id !== control.control_id ||
    actual.recorded_by !== control.operator_id ||
    actual.evidence_kind !== expected.evidence_kind ||
    actual.observed_at !== expected.observed_at ||
    actual.evidence_refs.length !== expected.evidence_refs.length
  ) {
    return false;
  }
  return expected.evidence_refs.every(
    (entry, index) =>
      actual.evidence_refs[index]?.artifact_ref === entry.artifact_ref &&
      actual.evidence_refs[index]?.artifact_digest === entry.artifact_digest,
  );
}
