import { canonicalDigest } from "../delivery-art/canonical-json.js";
import { HttpError } from "../errors.js";
import { projectSourceSnapshotSchema } from "./contracts.js";

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const commit = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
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
  if (!fields(value) || !text(value.operation_id, /^project-operation:[a-f0-9]{64}$/) || !text(value.command_id, identifier) ||
      value.scope_digest !== scopeDigest || !text(value.manifest_digest, digest) || !text(value.configuration_revision, identifier) ||
      !ownerStates.has(value.state) || !Number.isFinite(Date.parse(value.observed_at)) || !number(value.revision, 1) ||
      references.some(key => Object.hasOwn(value, key) && !text(value[key], reference)) ||
      (value.state === "ready" && (!value.instance_ref || !value.owner_receipt_ref))) {
    throw badOwner();
  }
  return Object.fromEntries([...copy, ...references].filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function scopeDigest({ installation_id, project_custody_ref, app_root, environment_ref }) {
  return canonicalDigest({ installation_id, project_custody_ref, app_root, environment_ref });
}

export function createProjectRuntimeManagement({ provider, selectAccess }) {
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
    const { binding, sourceSessionId, readOnly } = await selectAccess(input);
    const result = await provider.readProjectRuntimeInstance(binding);
    if (!exact(result, ["project_ref", "subject", "instance"]) || result.project_ref !== binding.project_ref ||
        !same(result.subject, binding.subject)) throw badOwner();
    if (result.instance === null) return { ...result, source_session_id: sourceSessionId, read_only: readOnly };
    if (!exact(result.instance, ["revision", "last_qualified", "operation"]) || !number(result.instance.revision, 1)) {
      throw badOwner();
    }
    const { last_qualified: lastQualified, operation, revision } = result.instance;
    if (lastQualified !== null &&
        (!exact(lastQualified, ["source", "source_manifest_digest", "configuration_revision", "artifact_digest", "instance_ref"]) ||
         !projectSourceSnapshotSchema.source(lastQualified.source) ||
         !text(lastQualified.source_manifest_digest, digest) || !text(lastQualified.artifact_digest, digest) ||
         !text(lastQualified.configuration_revision, identifier) || !text(lastQualified.instance_ref, reference))) throw badOwner();
    return { ...result, source_session_id: sourceSessionId, read_only: readOnly, instance: {
      revision, last_qualified: lastQualified, operation: operationView(operation, scopeDigest(binding.scope)),
    } };
  }

  async function controlInstance(input) {
    const { binding } = await selectAccess(input, { mutating: true });
    const command = input.command;
    if (!exact(command, ["command_id", "action", "expected_revision"]) || !text(command.command_id, identifier) ||
        !["stop", "resume"].includes(command.action) || !number(command.expected_revision, 1)) {
      throw new HttpError(400, "project_runtime_control_invalid", "Choose Stop or Resume on the current project instance.");
    }
    const selectedScope = scopeDigest(binding.scope);
    const operationId = `project-operation:${canonicalDigest({ scope: selectedScope, command_id: command.command_id }).slice(7)}`;
    const operation = operationView(await provider.controlProjectRuntime({
      ...command, scope: binding.scope, operation_id: operationId,
    }), selectedScope);
    if (operation.operation_id !== operationId || operation.command_id !== command.command_id) throw badOwner();
    return operation;
  }
  return { settings, inspectSettings, saveSettings, instance, controlInstance };
}
