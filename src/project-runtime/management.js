import { canonicalDigest } from "../delivery-art/canonical-json.js";
import { HttpError } from "../errors.js";
import { projectSourceSnapshotSchema } from "./contracts.js";

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const commit = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const operationRef = /^project-operation:[a-f0-9]{64}$/;
const pageCursor = /^[a-f0-9]{64}$/;
const variable = /^[A-Z][A-Z0-9_]{0,63}$/;
const origin = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]{1,5}$/;
const reference = /^[A-Za-z][A-Za-z0-9._:/%-]{0,511}$/;
const recipes = new Set(["static", "node-frontend", "node-api", "node-frontend-api", "no-runtime"]);
const ownerStates = new Set(["preparing", "building", "starting", "ready", "failed", "stopped", "stale", "unknown"]);
const optionsFields = ["variable_names", "run_ports", "embedding_origins", "resources", "max_data_mib"];
const settingsFields = ["development_variables", "resources", "run_port", "data_mib", "embedding_origin"];
const fields = value => value && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => fields(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const text = (value, pattern) => typeof value === "string" && pattern.test(value);
const commitment = value => value === null || text(value, commit);
const boundedStrings = (values, pattern, limit) => Array.isArray(values) && values.length <= limit &&
  values.every(value => text(value, pattern));
const number = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const same = (left, right) => fields(left) && canonicalDigest(left) === canonicalDigest(right);
const badOwner = () => new HttpError(502, "project_runtime_management_mismatch",
  "The current project settings or instance could not be verified with Platform.");

function resources(value) {
  const keys = ["cpu_millis", "memory_mib", "temporary_mib"];
  return exact(value, ["build", "serve"]) &&
    Object.values(value).every(role => exact(role, keys) && Object.values(role).every(amount => number(amount, 1)));
}

function settingsView(value, access, kind) {
  const binding = access.binding;
  const extras = kind === "inspect" ? ["compatible_recipes", "recommended_recipe"] : kind === "save" ? ["changed"] : [];
  const keys = ["scope", "subject", "project_ref", "setup", "source_commit", "configured_source_commit",
    "save_command_id", "configured", "settings", "options", ...extras];
  if (!exact(value, keys) || value.project_ref !== binding.project_ref ||
      !same(value.scope, binding.scope) || !same(value.subject, binding.subject) ||
      typeof value.configured !== "boolean" ||
      (value.configured ? !projectSourceSnapshotSchema.setup(value.setup) : value.setup !== null) ||
      !commitment(value.source_commit) || !commitment(value.configured_source_commit) ||
      !(value.save_command_id === null || text(value.save_command_id, identifier))) throw badOwner();
  const { settings, options } = value;
  if (!exact(settings, settingsFields) || !exact(options, optionsFields) ||
      !boundedStrings(settings.development_variables, variable, 32) ||
      !boundedStrings(options.variable_names, variable, 32) ||
      !resources(settings.resources) || !resources(options.resources) ||
      !number(settings.run_port, 1024) || settings.run_port > 65535 ||
      !number(settings.data_mib) || !number(options.max_data_mib) ||
      !Array.isArray(options.run_ports) || options.run_ports.length > 32 ||
      !options.run_ports.every(port => number(port, 1024) && port <= 65535) ||
      !boundedStrings(options.embedding_origins, origin, 32) ||
      !(settings.embedding_origin === null || text(settings.embedding_origin, origin))) throw badOwner();
  if (kind === "inspect" &&
      (!Array.isArray(value.compatible_recipes) || value.compatible_recipes.length > recipes.size ||
       !value.compatible_recipes.every(recipe => recipes.has(recipe)) ||
       !value.compatible_recipes.includes(value.recommended_recipe))) throw badOwner();
  if (kind === "save" && typeof value.changed !== "boolean") throw badOwner();
  return { ...value, source_session_id: access.sourceSessionId, read_only: access.readOnly };
}

function operationView(value, scopeDigest) {
  const copy = ["operation_id", "command_id", "scope_digest", "manifest_digest", "configuration_revision",
    "state", "observed_at", "revision"];
  const references = ["instance_ref", "owner_receipt_ref", "log_ref", "endpoint_ref"];
  if (!fields(value) || !text(value.operation_id, operationRef) || !text(value.command_id, identifier) ||
      value.scope_digest !== scopeDigest || !text(value.manifest_digest, digest) || !text(value.configuration_revision, identifier) ||
      !ownerStates.has(value.state) || !Number.isFinite(Date.parse(value.observed_at)) || !number(value.revision, 1) ||
      references.some(key => Object.hasOwn(value, key) && !text(value[key], reference)) ||
      (Object.hasOwn(value, "reason") && value.reason !== "idle") ||
      (Object.hasOwn(value, "data_reset") && (value.data_reset !== true ||
        !["stopped", "stale"].includes(value.state) || !value.owner_receipt_ref)) ||
      (value.state === "ready" && (!value.instance_ref || !value.owner_receipt_ref))) {
    throw badOwner();
  }
  return Object.fromEntries([...copy, ...references, "reason", "data_reset"]
    .filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function scopeDigest({ installation_id, project_custody_ref, app_root, environment_ref }) {
  return canonicalDigest({ installation_id, project_custody_ref, app_root, environment_ref });
}

function controlOperationId(scope, commandId) {
  return `project-operation:${canonicalDigest({ scope, command_id: commandId }).slice(7)}`;
}

function selectedOperation(value, scope, commandId, operationId) {
  const observation = operationView(value, scope);
  if (observation.command_id !== commandId || observation.operation_id !== operationId) throw badOwner();
  return observation;
}

function publicContext(access) {
  return { project_ref: access.binding.project_ref, subject: access.binding.subject,
    source_session_id: access.sourceSessionId, read_only: access.readOnly };
}

export function createProjectRuntimeManagement({ provider, selectAccess, bindings }) {
  async function settings(input) {
    const access = await selectAccess(input);
    const request = { ...access.binding };
    if (input.configurationRevision !== undefined) {
      if (!text(input.configurationRevision, identifier)) {
        throw new HttpError(400, "project_runtime_settings_revision_invalid", "Choose a recorded settings revision.");
      }
      request.configuration_revision = input.configurationRevision;
    }
    return settingsView(await provider.readProjectRuntimeSettings(request), access, "read");
  }

  async function inspectSettings(input) {
    const access = await selectAccess(input);
    const current = settingsView(await provider.readProjectRuntimeSettings(access.binding), access, "read");
    if (current.source_commit === null) {
      throw new HttpError(409, "project_runtime_source_inspection_unavailable",
        "An exact repository revision must be admitted before inspecting this project.");
    }
    return settingsView(await provider.inspectProjectRuntimeSettings({
      ...access.binding, source_commit: current.source_commit,
    }), access, "inspect");
  }

  async function saveSettings(input) {
    const access = await selectAccess(input, { mutating: true });
    const command = input.command;
    if (!exact(command, ["command_id", "expected_revision", "source_commit", "recipe_id", "changes"]) ||
        !text(command.command_id, identifier) || !text(command.source_commit, commit) ||
        !(command.expected_revision === null || text(command.expected_revision, identifier)) ||
        !recipes.has(command.recipe_id) || !fields(command.changes) ||
        Object.keys(command.changes).some(key => !settingsFields.includes(key))) {
      throw new HttpError(400, "project_runtime_settings_invalid", "Save the selected recipe and project settings for the inspected revision.");
    }
    const result = settingsView(await provider.saveProjectRuntimeSettings({ ...access.binding, ...command }), access, "save");
    if (result.changed && result.save_command_id !== command.command_id) throw badOwner();
    return result;
  }

  async function instance(input) {
    const access = await selectAccess(input);
    const { binding } = access;
    const includeConfirmation = input.includeResetConfirmation === true && !access.readOnly;
    const result = await provider.readProjectRuntimeInstance(includeConfirmation
      ? { ...binding, include_reset_confirmation: true } : binding);
    if (!exact(result, ["project_ref", "subject", "instance"]) || result.project_ref !== binding.project_ref ||
        !same(result.subject, binding.subject)) throw badOwner();
    if (result.instance === null) return { ...publicContext(access), instance: null };
    const instanceFields = ["revision", "last_qualified", "operation"];
    if (includeConfirmation) instanceFields.push("reset_data_revision");
    if (!exact(result.instance, instanceFields) || !number(result.instance.revision, 1)) {
      throw badOwner();
    }
    const { last_qualified: lastQualified, operation, revision } = result.instance;
    if (lastQualified !== null &&
        (!exact(lastQualified, ["source", "source_manifest_digest", "configuration_revision", "artifact_digest", "instance_ref"]) ||
         !projectSourceSnapshotSchema.source(lastQualified.source) ||
         !text(lastQualified.source_manifest_digest, digest) || !text(lastQualified.artifact_digest, digest) ||
         !text(lastQualified.configuration_revision, identifier) || !text(lastQualified.instance_ref, reference))) throw badOwner();
    const confirmation = result.instance.reset_data_revision;
    if (includeConfirmation && confirmation !== null && (!text(confirmation, digest) || operation?.state !== "stopped")) {
      throw badOwner();
    }
    return { ...publicContext(access), instance: {
      revision, last_qualified: lastQualified, operation: operationView(operation, scopeDigest(binding.scope)),
      ...(input.includeResetConfirmation && { reset_data_revision: confirmation ?? null }),
    } };
  }

  async function instances(input) {
    const access = await selectAccess(input);
    const { after, limit } = input;
    if (after !== null && !text(after, pageCursor) || !number(limit, 1) || limit > 50) {
      throw new HttpError(400, "project_runtime_instance_page_invalid", "Choose a valid instance page.");
    }
    const installationId = access.binding.scope.installation_id;
    const page = await provider.listProjectRuntimeInstances({ installation_id: installationId, after, limit });
    if (!exact(page, ["instances", "next_after"]) || !Array.isArray(page.instances) || page.instances.length > limit ||
        page.next_after !== null && (!text(page.next_after, pageCursor) || !page.instances.length ||
          (after !== null && page.next_after <= after))) throw badOwner();

    const visible = [];
    for (const row of page.instances) {
      if (!exact(row, ["project_ref", "subject", "scope", "instance_ref", "operation"]) ||
          !text(row.project_ref, identifier) || !projectSourceSnapshotSchema.scope(row.scope) ||
          row.scope.installation_id !== installationId || !text(row.instance_ref, reference)) throw badOwner();
      const binding = bindings.get(row.project_ref);
      if (!binding) continue;
      if (!same(row.scope, binding.scope) || !same(row.subject, binding.subject)) throw badOwner();
      const selector = binding.subject.kind === "delivery"
        ? { workItemId: binding.subject.ref } : { requestId: binding.subject.ref };
      let selected;
      try {
        selected = binding === access.binding ? access
          : await selectAccess({ callerId: input.callerId, operatorId: input.operatorId, ...selector });
      } catch (error) {
        if (error instanceof HttpError && (error.code === "project_runtime_setup_unavailable" ||
            [403, 404].includes(error.statusCode))) continue;
        throw error;
      }
      visible.push({ ...publicContext(selected), instance_ref: row.instance_ref,
        operation: operationView(row.operation, scopeDigest(binding.scope)) });
    }
    return { instances: visible, next_after: page.next_after };
  }

  async function readInstanceOperation(input) {
    const { binding } = await selectAccess(input);
    const { commandId } = input;
    const scope = scopeDigest(binding.scope);
    const operationId = input.operationId ?? controlOperationId(scope, commandId);
    if (!text(commandId, identifier) || !text(operationId, operationRef)) {
      throw new HttpError(400, "project_runtime_operation_invalid", "Choose the original project command and operation.");
    }
    return selectedOperation(await provider.readProjectRuntime({
      scope: binding.scope, command_id: commandId, operation_id: operationId,
    }), scope, commandId, operationId);
  }

  async function instanceLogs(input) {
    const access = await selectAccess(input);
    const { commandId, operationId, stream, lines, byteLimit } = input;
    if (!text(commandId, identifier) || !text(operationId, operationRef) || !["primary", "api"].includes(stream) ||
        !number(lines, 1) || lines > 300 || !number(byteLimit, 1) || byteLimit > 65_536) {
      throw new HttpError(400, "project_runtime_log_selection_invalid", "Choose a bounded log view for the selected operation.");
    }
    const result = await provider.readProjectRuntimeLogs({ ...access.binding, command_id: commandId,
      operation_id: operationId, stream, lines, byte_limit: byteLimit });
    if (!exact(result, ["project_ref", "operation_id", "command_id", "stream", "logs"]) ||
        result.project_ref !== access.binding.project_ref || result.operation_id !== operationId ||
        result.command_id !== commandId || result.stream !== stream) throw badOwner();
    const { logs } = result;
    if (logs !== null && (!exact(logs, ["text", "truncated"]) || typeof logs.text !== "string" ||
        Buffer.byteLength(logs.text, "utf8") > byteLimit ||
        (logs.text !== "" && logs.text.split("\n").length > lines) || typeof logs.truncated !== "boolean")) throw badOwner();
    return result;
  }

  async function controlInstance(input) {
    const { binding } = await selectAccess(input, { mutating: true });
    const command = input.command;
    const required = ["command_id", "action", "expected_revision"];
    const reset = command?.action === "reset";
    if (reset) required.push("confirmed_data_revision");
    if (!exact(command, required) || !text(command.command_id, identifier) ||
        !["stop", "resume", "reset"].includes(command.action) || !number(command.expected_revision, 1) ||
        (reset && !text(command.confirmed_data_revision, digest))) {
      throw new HttpError(400, "project_runtime_control_invalid", "Choose a control for the current instance and confirm its data revision for Reset.");
    }
    const scope = scopeDigest(binding.scope);
    const operationId = controlOperationId(scope, command.command_id);
    return selectedOperation(await provider.controlProjectRuntime({
      ...command, scope: binding.scope, operation_id: operationId,
    }), scope, command.command_id, operationId);
  }

  return { settings, inspectSettings, saveSettings, instance, instances, readInstanceOperation, instanceLogs, controlInstance };
}
