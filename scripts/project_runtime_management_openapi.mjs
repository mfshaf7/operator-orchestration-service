const reference = name => ({ $ref: `#/components/schemas/${name}` });
const nullable = value => ({ oneOf: [value, { type: "null" }] });
const closed = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const label = { type: "string", minLength: 1, maxLength: 512 };
const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$" };
const count = { type: "integer", minimum: 0 };
const positive = { type: "integer", minimum: 1 };
const operationId = { type: "string", pattern: "^project-operation:[a-f0-9]{64}$" };
const cursor = { type: "string", pattern: "^[a-f0-9]{64}$" };
const port = { type: "integer", minimum: 1024, maximum: 65535 };
const commit = { type: "string", pattern: "^[a-f0-9]{40}$" };
const digest = { type: "string", pattern: "^sha256:[a-f0-9]{64}$" };
const recipe = { type: "string", enum: ["static", "node-frontend", "node-api", "node-frontend-api", "no-runtime"] };
const variable = { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,63}$" };
const origin = { type: "string", pattern: "^https?://(?:localhost|127[.]0[.]0[.]1|\\[::1\\]):[0-9]{1,5}$" };
const configuration = closed({ recipe_id: recipe, configuration_revision: id });
const subject = closed({ kind: { enum: ["prototype", "delivery"] }, ref: id });
const limit = closed({ cpu_millis: positive, memory_mib: positive, temporary_mib: positive });
const resources = closed({ build: limit, serve: limit });
const generation = { type: "string", format: "date-time" };
const settings = { development_variables: { type: "array", maxItems: 32, items: variable },
  resources, run_port: port, data_mib: count, embedding_origin: nullable(origin) };
const context = { project_ref: id, subject, source_session_id: nullable(id), read_only: { type: "boolean" } };
const configurationProperties = { ...context, scope: closed({ installation_id: id, project_custody_ref: id,
  repository_id: positive, app_root: label, dependency_paths: { type: "array", maxItems: 64, items: label }, environment_ref: id }),
  configured: { type: "boolean" }, setup: nullable(configuration), source_commit: nullable(commit),
  configured_source_commit: nullable(commit), save_command_id: nullable(id), settings: closed(settings),
  options: closed({ variable_names: settings.development_variables, run_ports: { type: "array", maxItems: 32, items: port },
    embedding_origins: { type: "array", maxItems: 32, items: origin }, resources, max_data_mib: count }) };
const operation = closed({
  operation_id: operationId, command_id: id, scope_digest: digest, manifest_digest: digest, configuration_revision: id,
  state: { enum: ["preparing", "building", "starting", "ready", "failed", "stopped", "stale", "unknown"] },
  observed_at: generation, revision: positive, instance_ref: label, owner_receipt_ref: label, log_ref: label, endpoint_ref: label,
  reason: { const: "idle" }, data_reset: { const: true },
}, ["operation_id", "command_id", "scope_digest", "manifest_digest", "configuration_revision", "state", "observed_at", "revision"]);
const qualified = closed({ source: closed({ kind: { const: "saved-draft" }, session_id: id, base_commit: commit,
  revision: label, change_set_digest: digest }), source_manifest_digest: digest, configuration_revision: id, artifact_digest: digest, instance_ref: label });
export const projectRuntimeManagementSchemas = {
  ProjectRuntimeSettingsRead: closed(configurationProperties),
  ProjectRuntimeSettingsInspection: closed({ ...configurationProperties,
    compatible_recipes: { type: "array", maxItems: 5, items: recipe }, recommended_recipe: recipe }),
  ProjectRuntimeSettingsSaved: closed({ ...configurationProperties, changed: { type: "boolean" } }),
  ProjectRuntimeSettingsCommand: closed({ command_id: id, expected_revision: nullable(id), source_commit: commit, recipe_id: recipe,
    changes: closed({ ...settings, development_variables: { type: "object", maxProperties: 32,
      additionalProperties: nullable({ type: "string", maxLength: 512 }) } }, []) }),
  ProjectRuntimeInstanceRead: closed({ ...context, instance: nullable(closed({ revision: positive, last_qualified: nullable(qualified),
    operation: reference("ProjectRuntimeInstanceOperation"), reset_data_revision: nullable(digest),
  }, ["revision", "last_qualified", "operation"])) }),
  ProjectRuntimeInstanceOperation: operation,
  ProjectRuntimeInstanceCommand: { oneOf: [
    closed({ command_id: id, action: { enum: ["stop", "resume"] }, expected_revision: positive }),
    closed({ command_id: id, action: { const: "reset" }, expected_revision: positive, confirmed_data_revision: digest }),
  ] },
  ProjectRuntimeInstancePage: closed({
    instances: { type: "array", maxItems: 50, items: closed({ ...context, instance_ref: label,
      operation: reference("ProjectRuntimeInstanceOperation") }) },
    next_after: nullable(cursor),
  }),
  ProjectRuntimeInstanceLogs: closed({ project_ref: id, command_id: id, operation_id: operationId,
    stream: { enum: ["primary", "api"] }, logs: nullable(closed({
      text: { type: "string", maxLength: 65_536 }, truncated: { type: "boolean" },
    })) }),
};

const hash = "a".repeat(40);
const sum = "sha256:" + "a".repeat(64);
const capacity = { build: { cpu_millis: 400, memory_mib: 256, temporary_mib: 128 },
  serve: { cpu_millis: 200, memory_mib: 128, temporary_mib: 64 } };
const sampleOperation = { operation_id: "project-operation:" + "a".repeat(64), command_id: "project-command:sample",
  scope_digest: sum, manifest_digest: sum, configuration_revision: "project-setup:sample:1", state: "preparing",
  observed_at: "2026-11-29T00:00:00Z", revision: 2 };
const sampleSave = { command_id: "settings-save:sample", expected_revision: null, source_commit: hash, recipe_id: "static",
  changes: { run_port: 3000, development_variables: { APP_MODE: "local" } } };
const sampleControl = { command_id: sampleOperation.command_id, action: "stop", expected_revision: 1 };

export function projectRuntimeManagementPaths() {
  const paths = {};
  const errors = {};
  for (const [status, message] of Object.entries({
    400: "The settings or instance command is invalid.", 403: "The current caller or operator cannot access this project.",
    409: "The project's binding, source revision or settings must be refreshed.", 502: "Platform did not confirm the selected project.",
    503: "The admitted owner connection is unavailable.",
  })) errors[status] = { description: message, content: { "application/json": { schema: reference("ErrorResponse"),
    example: { error: "project_runtime_request_rejected", message, details: null } } } };

  const commandParameter = { name: "command_id", in: "path", required: true, schema: id };
  const selectedOperation = { name: "operation_id", in: "query", schema: operationId };
  for (const kind of ["delivery", "prototype"]) {
    const delivery = kind === "delivery";
    const parameter = delivery ? "work_item_id" : "request_id";
    const path = delivery ? "/v1/delivery-work-items/{work_item_id}/work-session/project-runtime" :
      "/v1/prototype-source-requests/{request_id}/project-runtime";
    const sample = { project_ref: "project:sample", source_session_id: "source-session:sample", read_only: false,
      subject: { kind, ref: delivery ? "work-item-42" : "prototype-source-request:sample" } };
    const read = { ...sample, scope: { installation_id: "installation:local", project_custody_ref: "custody:sample",
      repository_id: 42, app_root: "app", dependency_paths: [], environment_ref: "dev-integration:local" },
      setup: null, configured: false, source_commit: hash, configured_source_commit: null, save_command_id: null,
      settings: { development_variables: [], resources: capacity, run_port: 3000, data_mib: 0, embedding_origin: null },
      options: { variable_names: ["APP_MODE"], run_ports: [3000], embedding_origins: [], resources: capacity, max_data_mib: 32 } };
    const operation = (suffix, description, schema, example, requestSchema, requestExample, status = 200, query = []) => ({
      operationId: `${kind}ProjectRuntime${suffix}`, summary: description, description,
      tags: [delivery ? "Delivery ART" : "Prototype Source Authoring"],
      security: [{ CallerIdHeader: [], CallerSecretHeader: [] }],
      "x-oos-owner": "operator-orchestration-service", "x-oos-primary-caller": "governance-operations-console",
      "x-oos-surface": "operator-facing", "x-oos-workflow-family": "prototype-source-authoring",
      parameters: [{ name: parameter, in: "path", required: true, schema: id },
        { name: "x-oos-operator-id", in: "header", required: true, schema: id }, ...query],
      ...(requestSchema && { requestBody: { required: true, description: "Bounded action on the admitted project.",
        content: { "application/json": { schema: reference(requestSchema), example: requestExample } } } }),
      responses: { [status]: { description, content: { "application/json": { schema: reference(schema), example } } }, ...errors },
    });
    paths[`${path}/settings`] = {
      get: operation("Settings", "Read current or recorded project settings and the admitted source context.",
        "ProjectRuntimeSettingsRead", read, null, null, 200, [{ name: "configuration_revision", in: "query", schema: id }]),
      post: operation("SaveSettings", "Save selected settings for the exact inspected revision without starting a run.",
        "ProjectRuntimeSettingsSaved", { ...read, configured: true, changed: true, configured_source_commit: hash,
          setup: { recipe_id: "static", configuration_revision: "project-setup:sample:1" }, save_command_id: sampleSave.command_id,
          settings: { ...read.settings, development_variables: ["APP_MODE"] } }, "ProjectRuntimeSettingsCommand", sampleSave),
    };
    paths[`${path}/settings/inspection`] = { get: operation("InspectSettings", "Inspect compatible recipes against the admitted Git tree.",
      "ProjectRuntimeSettingsInspection", { ...read, compatible_recipes: ["static", "no-runtime"], recommended_recipe: "static" }) };
    paths[`${path}/instance`] = { get: operation("Instance", "Read the original Platform operation for the current admitted project instance.",
      "ProjectRuntimeInstanceRead", { ...sample, instance: null }, null, null, 200,
      [{ name: "include_reset_confirmation", in: "query", schema: { type: "boolean", default: false } }]) };
    paths[`${path}/instances`] = { get: operation("Instances", "Page retained instances available to the operator in the selected installation.",
      "ProjectRuntimeInstancePage", { instances: [], next_after: null }, null, null, 200, [
        { name: "after", in: "query", schema: cursor },
        { name: "limit", in: "query", schema: { ...positive, maximum: 50, default: 20 } },
      ]) };
    paths[`${path}/instance/commands/{command_id}`] = { get: operation("InstanceOperation",
      "Read the original Platform operation for the selected project. Supply the recorded operation ID for a Run.",
      "ProjectRuntimeInstanceOperation", sampleOperation, null, null, 200, [commandParameter, selectedOperation]) };
    paths[`${path}/instance/commands/{command_id}/logs`] = { get: operation("InstanceLogs",
      "Read bounded logs from the selected operation and stream. A removed log source returns null.",
      "ProjectRuntimeInstanceLogs", { project_ref: sample.project_ref, command_id: sampleOperation.command_id,
        operation_id: sampleOperation.operation_id, stream: "primary", logs: null }, null, null, 200, [
        commandParameter, { ...selectedOperation, required: true },
        { name: "stream", in: "query", schema: { enum: ["primary", "api"], default: "primary" } },
        { name: "lines", in: "query", schema: { ...positive, maximum: 300, default: 100 } },
        { name: "byte_limit", in: "query", schema: { ...positive, maximum: 65_536, default: 16_384 } },
      ]) };
    paths[`${path}/instance/control`] = { post: operation("ControlInstance",
      "Request Stop, Resume or a confirmed Reset for the current project revision. Read the original result after an interruption.",
      "ProjectRuntimeInstanceOperation", sampleOperation, "ProjectRuntimeInstanceCommand", sampleControl, 202) };
  }
  return paths;
}
