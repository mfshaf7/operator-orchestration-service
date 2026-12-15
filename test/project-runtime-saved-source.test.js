import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { captureSavedProjectSource } from "../src/project-runtime/saved-source.js";
import { createSavedProjectRuntimeCommands } from "../src/project-runtime/commands.js";
import { createProjectRuntimeCommands } from "../src/project-runtime/source-commands.js";
import { createProjectRuntime } from "../src/project-runtime/runtime.js";
import { createDeliveryArtWorkSessionSourceAdapter } from "../src/delivery-art/work-session-cli-adapters.js";
import { createDeliveryArtSourceExecutorClient, createDeliveryArtSourceExecutorServer } from "../src/delivery-art/source-executor.js";
import { createPrototypeAuthoringFacade } from "../src/source-authoring/runtime.js";
import { createOperatorDraftEditor } from "../src/source-authoring/operator-drafts.js";
import { HttpError } from "../src/errors.js";

test("project settings use the authorized source context, keep inspection read-only, and acknowledge an exact save", async t => {
  const f = fixture(t);
  const identity = { callerId: "governance-operations-console", operatorId: "operator:local" };
  const workItemId = "work-item-42";
  const projectRef = "project:owner-settings";
  const sessionId = "source-session:local-settings";
  const binding = { project_ref: projectRef, scope: f.command.scope, subject: { kind: "delivery", ref: workItemId } };
  const sourceCommit = f.command.source.base_commit;
  const limits = { cpu_millis: 100, memory_mib: 128, temporary_mib: 64 };
  const resources = { build: limits, serve: limits };
  const readback = { ...binding, setup: null, configured: false, source_commit: sourceCommit,
    configured_source_commit: null, save_command_id: null,
    options: { variable_names: ["APP_MODE"], run_ports: [3000], embedding_origins: [], resources, max_data_mib: 32 },
    settings: { development_variables: [], resources, run_port: 3000, data_mib: 0, embedding_origin: null } };
  let closed = false;
  let retiring = false;
  let mismatched = false;
  let saveCount = 0;
  let controlCount = 0;
  let saved = null;
  let instance = null;
  const provider = {
    async readProjectRuntimeSettings(input) {
      assert.equal(input.project_ref, projectRef);
      assert.deepEqual(input.scope, binding.scope);
      return mismatched ? { ...readback, project_ref: "project:foreign" } : saved ?? readback;
    },
    async inspectProjectRuntimeSettings(input) {
      assert.deepEqual(input, { ...binding, source_commit: sourceCommit });
      return { ...readback, compatible_recipes: ["static", "no-runtime"], recommended_recipe: "static" };
    },
    async saveProjectRuntimeSettings(input) {
      assert.deepEqual(input.scope, binding.scope);
      assert.deepEqual(input.subject, binding.subject);
      assert.equal(input.expected_revision, null);
      assert.equal(input.source_commit, sourceCommit);
      saveCount += 1;
      saved = { ...readback, configured_source_commit: sourceCommit, configured: true,
        setup: { recipe_id: input.recipe_id, configuration_revision: "setup:accepted" }, save_command_id: input.command_id,
        settings: { ...readback.settings, development_variables: Object.keys(input.changes.development_variables) } };
      return { ...saved, changed: true };
    },
    async readProjectRuntimeInstance(input) {
      assert.deepEqual(input, binding);
      return { project_ref: projectRef, subject: binding.subject, instance };
    },
    async controlProjectRuntime(command) {
      assert.deepEqual(command.scope, binding.scope);
      assert.equal(command.action, "stop");
      assert.equal(command.expected_revision, 1);
      controlCount += 1;
      const { installation_id, project_custody_ref, app_root, environment_ref } = binding.scope;
      return { operation_id: command.operation_id, command_id: command.command_id,
        scope_digest: canonicalDigest({ installation_id, project_custody_ref, app_root, environment_ref }),
        manifest_digest: hash("disposable-manifest"), configuration_revision: "setup:accepted",
        state: "preparing", observed_at: "2026-11-29T00:00:00Z", revision: 2 };
    },
  };
  const management = createProjectRuntime({
    root: f.root, rawBindings: JSON.stringify([binding]), provider,
    operatorBindings: { [identity.callerId]: identity.operatorId },
    delivery: { async read() { return { state: closed ? "closed" : retiring ? "cleanup-blocked" : "source-work", session_id: sessionId,
      covered_work_item_ids: [workItemId], cleanup_receipt: closed ? { closed_by: identity.operatorId } : null }; } },
  });
  const callerSecret = "project-runtime-settings-test-caller-secret";
  const app = createApp({
    config: loadConfig({
      CALLER_ALLOWED_IDS: identity.callerId,
      CALLER_AUTH_SECRETS_JSON: JSON.stringify({ [identity.callerId]: callerSecret }),
      OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON: JSON.stringify({ [identity.callerId]: identity.operatorId }),
    }),
    platformOperationService: { projectRuntime: management },
  });
  async function request(suffix, { method = "GET", body, operatorId = identity.operatorId } = {}) {
    const input = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(input, { url: `/v1/delivery-work-items/${workItemId}/work-session/project-runtime${suffix}`, method,
      headers: { "x-oos-caller-id": identity.callerId, "x-oos-caller-secret": callerSecret,
        "x-oos-operator-id": operatorId, "content-type": "application/json" } });
    let status;
    let result;
    await app(input, { writeHead(code) { status = code; }, end(value) { result = JSON.parse(value); } });
    return { status, result };
  }

  assert.equal((await request("/settings", { operatorId: "operator:foreign" })).status, 403);
  assert.equal((await request("/settings/inspection?app_root=elsewhere")).status, 400);
  const inspected = await request("/settings/inspection");
  assert.equal(inspected.status, 200);
  assert.equal(inspected.result.recommended_recipe, "static");
  assert.equal(inspected.result.scope.app_root, f.command.scope.app_root);
  assert.equal(inspected.result.scope.repository_id, f.command.scope.repository_id);
  assert.equal(inspected.result.source_session_id, sessionId);
  assert.equal(inspected.result.configured, false);
  assert.equal(saveCount, 0);
  const command = { command_id: "project-settings:one", source_commit: sourceCommit, expected_revision: null,
    recipe_id: "static", changes: { development_variables: { APP_MODE: "private-test-value" } } };
  const send = (suffix, body) => request(suffix, { method: "POST", body });
  assert.equal((await send("/settings", { ...command, scope: f.command.scope })).status, 400);
  assert.equal((await send("/settings", { ...command, changes: { app_root: "." } })).status, 400);
  const result = await send("/settings", command);
  assert.equal(result.status, 200);
  assert.equal(result.result.changed, true);
  assert.equal(result.result.save_command_id, command.command_id);
  assert.equal(JSON.stringify(result).includes("private-test-value"), false);
  assert.equal((await request("/settings")).result.setup.configuration_revision, "setup:accepted");
  assert.equal((await request("/instance")).result.instance, null);
  assert.equal(saveCount, 1);
  const { installation_id, project_custody_ref, app_root, environment_ref } = binding.scope;
  const scopeDigest = canonicalDigest({ installation_id, project_custody_ref, app_root, environment_ref });
  instance = { revision: 1, last_qualified: null, operation: {
    operation_id: "project-operation:" + "a".repeat(64), command_id: "project:running",
    scope_digest: scopeDigest, manifest_digest: hash("disposable-manifest"),
    configuration_revision: "setup:accepted", observed_at: "2026-11-29T00:00:00Z", revision: 1,
    state: "ready", instance_ref: "project-runtime:disposable/frontend", owner_receipt_ref: "owner:disposable",
  } };
  assert.equal((await request("/instance")).result.instance.operation.state, "ready");
  assert.equal(controlCount, 0);
  const stop = { command_id: "stop:requested", action: "stop", expected_revision: 1 };
  assert.equal((await send("/instance/control", { ...stop, action: "reset" })).status, 400);
  const stopped = await send("/instance/control", stop);
  assert.equal(stopped.status, 202);
  assert.equal(stopped.result.command_id, stop.command_id);
  assert.equal(controlCount, 1);
  retiring = true;
  assert.equal((await request("/settings")).result.read_only, true);
  assert.equal((await send("/settings", command)).status, 409);
  assert.equal((await send("/instance/control", { command_id: "stop:retiring", action: "stop", expected_revision: 1 })).status, 409);
  retiring = false;
  closed = true;
  assert.equal((await request("/settings")).result.read_only, true);
  assert.equal((await send("/settings", command)).status, 409);
  assert.equal((await send("/instance/control", { command_id: "stop:closed", action: "stop", expected_revision: 1 })).status, 409);
  mismatched = true;
  assert.equal((await request("/settings")).status, 502);
  assert.equal(saveCount, 1);
  assert.equal(controlCount, 1);
});

test("runtime management checks project access, selected logs, and readback of a lost Reset reply", async t => {
  const f = fixture(t);
  const callerId = "governance-operations-console";
  const operatorId = "operator:local";
  const callerSecret = "project-runtime-management-test-secret";
  const workItemId = "work-item-42";
  const binding = { scope: f.command.scope, project_ref: "project:instance",
    subject: { kind: "delivery", ref: workItemId } };
  const other = { ...binding, project_ref: "project:other",
    scope: { ...binding.scope, project_custody_ref: "project:other", repository_id: 43 },
    subject: { kind: "delivery", ref: "work-item-43" } };
  const scope = binding.scope;
  const scopeDigest = canonicalDigest({ installation_id: scope.installation_id,
    project_custody_ref: scope.project_custody_ref, app_root: scope.app_root, environment_ref: scope.environment_ref });
  const oldOperation = { operation_id: "project-operation:" + "a".repeat(64), command_id: "run:recorded",
    scope_digest: scopeDigest, state: "stopped", manifest_digest: hash("manifest"), configuration_revision: "setup:local",
    revision: 2, observed_at: "2026-11-29T00:00:00Z" };
  const confirmation = hash("confirmed-volume");
  let reset;
  let published = false;
  let submissions = 0;
  let logs = null;
  const provider = {
    async listProjectRuntimeInstances({ installation_id, after, limit }) {
      assert.equal(installation_id, scope.installation_id);
      assert.equal(limit, 1);
      const row = { ...(after === null ? other : binding), instance_ref: "instance:recorded", operation: oldOperation };
      return { instances: [row], next_after: after === null ? "a".repeat(64) : null };
    },
    async readProjectRuntimeInstance({ include_reset_confirmation, ...input }) {
      assert.deepEqual(input, binding);
      return { project_ref: binding.project_ref, subject: binding.subject, instance: { revision: 2,
        last_qualified: null, operation: oldOperation,
        ...(include_reset_confirmation && { reset_data_revision: confirmation }) } };
    },
    async readProjectRuntimeLogs(input) {
      assert.deepEqual(input, { ...binding, command_id: oldOperation.command_id, operation_id: oldOperation.operation_id,
        stream: "api", lines: 2, byte_limit: 32 });
      return { project_ref: binding.project_ref, command_id: input.command_id, operation_id: input.operation_id,
        stream: input.stream, logs };
    },
    async controlProjectRuntime(input) {
      assert.deepEqual(input.scope, scope);
      if (input.confirmed_data_revision !== confirmation) {
        throw new HttpError(409, "platform_operation_provider_conflict", "The selection changed.");
      }
      submissions += 1;
      reset = { ...oldOperation, operation_id: input.operation_id, command_id: input.command_id,
        state: "preparing", revision: 3 };
      throw new HttpError(503, "platform_operation_provider_unavailable", "Reply lost.");
    },
    async readProjectRuntime(input) {
      assert.deepEqual(input, { scope, command_id: reset.command_id, operation_id: reset.operation_id });
      return published ? { ...reset, state: "stale", data_reset: true, owner_receipt_ref: "owner:reset" } : reset;
    },
  };
  const runtime = createProjectRuntime({ root: f.root, rawBindings: JSON.stringify([binding, other]),
    operatorBindings: { [callerId]: operatorId }, provider, delivery: { async read(input) {
      return input.workItemId === workItemId ? { state: "source-work", session_id: "session:local",
        covered_work_item_ids: [workItemId] } : null;
    } } });
  const app = createApp({ config: loadConfig({ CALLER_ALLOWED_IDS: callerId,
    CALLER_AUTH_SECRETS_JSON: JSON.stringify({ [callerId]: callerSecret }),
    OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON: JSON.stringify({ [callerId]: operatorId }) }),
    platformOperationService: { projectRuntime: runtime } });
  async function request(suffix, body, operator = operatorId) {
    const input = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(input, { url: `/v1/delivery-work-items/${workItemId}/work-session/project-runtime${suffix}`,
      method: body ? "POST" : "GET", headers: { "x-oos-caller-id": callerId, "x-oos-caller-secret": callerSecret,
        "x-oos-operator-id": operator, "content-type": "application/json" } });
    const result = {};
    await app(input, { writeHead(status, headers) { Object.assign(result, { status, headers }); },
      end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  const page = await request("/instances?limit=1");
  assert.deepEqual(page.body, { instances: [], next_after: "a".repeat(64) });
  assert.equal((await request("/instances?limit=1&after=" + page.body.next_after)).body.instances[0].project_ref, binding.project_ref);
  assert.equal((await request("/instances?limit=0")).status, 400);
  assert.equal((await request("/instances", undefined, "operator:foreign")).status, 403);
  const logPath = `/instance/commands/${oldOperation.command_id}/logs?operation_id=${oldOperation.operation_id}&stream=api&lines=2&byte_limit=32`;
  assert.equal((await request(logPath)).body.logs, null);
  logs = { text: "first\nsecond", truncated: true };
  const selected = await request(logPath);
  assert.deepEqual(selected.body.logs, logs);
  assert.equal(selected.headers["Cache-Control"], "no-store");
  assert.equal((await request(logPath, undefined, "operator:foreign")).status, 403);
  assert.equal((await request(logPath.replace("lines=2", "lines=301"))).status, 400);
  logs = { text: "x".repeat(33), truncated: false };
  assert.equal((await request(logPath)).status, 502);
  assert.equal((await request("/instance")).body.instance.reset_data_revision, undefined);
  assert.equal((await request("/instance?include_reset_confirmation=true")).body.instance.reset_data_revision, confirmation);
  const input = { command_id: "reset:original", expected_revision: 2, action: "reset" };
  assert.equal((await request("/instance/control", input)).status, 400);
  assert.equal((await request("/instance/control", { ...input, confirmed_data_revision: hash("old-volume") })).status, 409);
  assert.equal((await request("/instance/control", { ...input, confirmed_data_revision: confirmation })).status, 503);
  const pending = await request("/instance/commands/reset:original");
  assert.equal(pending.body.state, "preparing");
  assert.equal(pending.body.data_reset, undefined);
  published = true;
  const settled = await request("/instance/commands/reset:original");
  assert.equal(settled.body.operation_id, pending.body.operation_id);
  assert.equal(settled.body.data_reset, true);
  assert.equal(settled.body.owner_receipt_ref, "owner:reset");
  assert.equal(submissions, 1);
});

const hash = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "project-runtime-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = path.join(root, "repo");
  const snapshotRoot = path.join(root, "snapshots");
  mkdirSync(repository);
  mkdirSync(snapshotRoot);
  const git = (...args) => execFileSync("git", args, {
    cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init");
  git("config", "user.name", "Source test");
  git("config", "user.email", "source-test@example.invalid");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");
  const write = (name, value) => {
    const file = path.join(repository, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const binary = Buffer.alloc(1_250_000, 0xc7);
  write("apps/site/index.txt", "\uFEFFbase\r\n");
  write("apps/site/obsolete.txt", "remove\n");
  write("apps/site/assets/image.bin", binary);
  write("packages/theme/style.css", ".card {}\n");
  write("apps/elsewhere/index.txt", "outside\n");
  const commit = () => {
    git("add", ".");
    git("commit", "-m", "Record test source");
    return git("rev-parse", "HEAD");
  };
  const command = {
    repository, snapshotRoot,
    commandId: "project-command:original",
    scope: {
      installation_id: "installation:local", project_custody_ref: "custody:site-v1",
      repository_id: 123, app_root: "apps/site", dependency_paths: ["packages/theme"],
      environment_ref: "dev-integration:local",
    },
    source: { kind: "committed", base_commit: commit(), session_id: "source-session:site" },
    setup: { recipe_id: "node-frontend", configuration_revision: "setup:v3" },
    limits: { max_files: 80, max_bytes: 2_000_000, max_tree_bytes: 36_000 },
  };
  const snapshot = reference => path.join(snapshotRoot, reference.manifest_digest.slice(7));
  return { root, binary, repository, snapshotRoot, git, write, commit, snapshot, command };
}

function savedDraft(input, operations) {
  const changeSet = { schema_version: 1, base_commit: input.source.base_commit,
    session_id: input.source.session_id, operations };
  const revision = "2026-11-26T03:59:00.000Z";
  return { ...input,
    source: { ...input.source, kind: "saved-draft", revision, change_set_digest: canonicalDigest(changeSet) },
    saved: { revision, change_set: changeSet },
  };
}

test("source-only projects reject Run before retaining a snapshot or command", async t => {
  const f = fixture(t);
  const selected = savedDraft(f.command, []);
  const selection = {
    ...selected, project_ref: "project:documentation", subject: { kind: "delivery", ref: "work-item-42" },
    setup: { ...selected.setup, recipe_id: "no-runtime" },
  };
  const identity = { callerId: "console", operatorId: "operator:example", commandId: f.command.commandId };
  const commands = createSavedProjectRuntimeCommands({
    root: path.join(f.root, "commands"),
    authority: { resolve: async () => selection, capture: () => assert.fail("Source-only Run must not capture source") },
    platform: { submit: () => assert.fail("Source-only Run must not reach Platform") },
  });
  await assert.rejects(commands.accept({
    ...identity,
    request: {
      command_id: identity.commandId, project_ref: selection.project_ref, expected_revision: 0,
      source_revision: selection.source.revision, source_digest: selection.source.change_set_digest,
      configuration_revision: selection.setup.configuration_revision,
    },
  }), { code: "project_runtime_no_workload", statusCode: 409 });
  assert.throws(() => commands.read(identity), { code: "project_runtime_command_not_found", statusCode: 404 });
});

test("snapshots pinned Git bytes with the exact saved overlay, a large asset, and only admitted dependencies", async t => {
  const f = fixture(t);
  f.write("apps/site/index.txt", "a newer checkout\n");
  f.commit();
  const nextText = "\uFEFFsaved\r\nmore\r\n";
  const command = savedDraft(f.command, [
    { path: "apps/site/index.txt", action: "patch", content: "saved", expected_digest: hash("\uFEFFbase\r\n"),
      patch: { offset_utf16: 1, before: "base", additional: [{ offset_utf16: 7, before: "", content: "more\r\n" }] } },
    { path: "apps/site/obsolete.txt", action: "delete", content: null, expected_digest: hash("remove\n") },
    { path: "apps/site/new/components.txt", action: "create", content: "new\n", expected_digest: null },
  ]);
  const reference = await captureSavedProjectSource(command);
  const directory = f.snapshot(reference);
  const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json")));
  assert.equal(canonicalDigest(manifest), reference.manifest_digest);
  assert.deepEqual(manifest.source, command.source);
  assert.deepEqual(manifest.setup, command.setup);
  assert.equal(manifest.command_id, command.commandId);
  assert.deepEqual(manifest.files.map(file => file.path), [
    "apps/site/assets/image.bin", "apps/site/index.txt", "apps/site/new/components.txt", "packages/theme/style.css",
  ]);
  for (const [name, bytes] of Object.entries({
    "apps/site/assets/image.bin": f.binary, "apps/site/index.txt": Buffer.from(nextText),
    "apps/site/new/components.txt": Buffer.from("new\n"),
    "packages/theme/style.css": Buffer.from(".card {}\n"),
  })) {
    const file = manifest.files.find(entry => entry.path === name);
    assert.equal(file.blob_digest, hash(bytes));
    assert.equal(file.size, bytes.length);
    assert.deepEqual(readFileSync(path.join(directory, "blobs", file.blob_digest.slice(7))), bytes);
  }
  assert.deepEqual(await captureSavedProjectSource(command), reference);
  assert.deepEqual(readdirSync(f.snapshotRoot), [reference.manifest_digest.slice(7)]);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(readFileSync(path.join(f.repository, "apps/site/index.txt"), "utf8"), "a newer checkout\n");
});

test("mismatched source, baseline or scope cannot publish a snapshot", async t => {
  const f = fixture(t);
  const valid = savedDraft(f.command, [
    { path: "apps/site/index.txt", action: "replace", content: "new", expected_digest: hash("\uFEFFbase\r\n") },
  ]);
  await assert.rejects(captureSavedProjectSource({ ...valid,
    saved: { ...valid.saved, revision: "another revision" },
  }), { code: "project_source_draft_changed" });
  await assert.rejects(captureSavedProjectSource(savedDraft(f.command, [
    { path: "apps/site/index.txt", action: "replace", content: "new", expected_digest: hash("another base") },
  ])), { code: "project_source_baseline_changed" });
  await assert.rejects(captureSavedProjectSource(savedDraft(f.command, [
    { path: "apps/elsewhere/new.txt", action: "create", content: "not in scope", expected_digest: null },
  ])), { code: "project_source_outside_scope" });
  await assert.rejects(captureSavedProjectSource({ ...f.command,
    limits: { ...f.command.limits, max_bytes: 100 },
  }), { code: "project_source_source_over_limit" });
  assert.deepEqual(readdirSync(f.snapshotRoot), []);
});

test("links, case-folded directory collisions and altered retained blobs cannot be used", async t => {
  const f = fixture(t);
  const reference = await captureSavedProjectSource(f.command);
  const dir = f.snapshot(reference);
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json")));
  const blob = manifest.files.find(row => row.path === "apps/site/index.txt").blob_digest.slice(7);
  writeFileSync(path.join(dir, "blobs", blob), "invalid");
  await assert.rejects(captureSavedProjectSource(f.command), { code: "project_source_snapshot_changed" });
  await assert.rejects(captureSavedProjectSource(savedDraft(f.command, [
    { path: "apps/site/Assets/new.txt", action: "create", content: "collision", expected_digest: null },
  ])), { code: "project_source_path_collision" });
  symlinkSync("../elsewhere/index.txt", path.join(f.repository, "apps/site/link"));
  const base_commit = f.commit();
  await assert.rejects(captureSavedProjectSource({ ...f.command, source: { ...f.command.source, base_commit } }),
    { code: "project_source_entry_unsupported" });
  assert.deepEqual(readdirSync(f.snapshotRoot), [reference.manifest_digest.slice(7)]);
});

test("the acknowledged draft traverses the real source executor and survives a lost Platform reply", async t => {
  const f = fixture(t);
  const callerId = "console";
  const operatorId = "operator:example";
  const workItemId = "work-item-42";
  const createdAt = "2026-11-26T03:00:00.000Z";
  const now = "2026-11-26T04:00:00.000Z";
  const session = {
    session_id: f.command.source.session_id, caller_id: callerId, operator: { id: operatorId },
    covered_work_item_ids: [workItemId], owner_repo: "repo", created_at: createdAt,
    landing_unit: { base_commit: f.command.source.base_commit, branch: f.git("branch", "--show-current") },
  };
  const artifacts = new Map();
  let editor = { attempts: [], revision: createdAt };
  const saveDraft = createOperatorDraftEditor({
    enabled: true, sessionFor: () => session, readRecord: () => editor,
    assertIdentity(actual, caller, operator) {
      assert.equal(actual.caller_id, caller);
      assert.equal(actual.operator.id, operator);
    },
    writeRecord(_session, record) { editor = record; },
    withLock: (_session, callback) => callback(),
    putArtifact(_session, name, value) { artifacts.set(name, value); return name; },
    readArtifact: (_session, ref) => artifacts.get(ref),
    validateDraft: async (_session, changeSet) => {
      assert.equal(changeSet.base_commit, f.command.source.base_commit);
    },
    project: record => ({ revision: record.revision }),
    nextRevision: record => new Date(Math.max(Date.parse(now), Date.parse(record.revision) + 1)).toISOString(),
    clock: () => new Date(now),
    error: (code, message, options) => new HttpError(options.statusCode, code, message),
  });
  async function save(id, content, prior = null) {
    return saveDraft({ callerId, operatorId, subjectRef: workItemId, request: {
      schema_version: 1, command_id: id, execution_id: "editor:site", expected_revision: editor.revision,
      expected_change_set_digest: prior, requested_at: now, objective: "Update the project preview.",
      input_origin: "manual", retry_of: null, commit_message: "Update test project",
      operations: [{ path: "apps/site/index.txt", action: "replace", content, expected_digest: hash("\uFEFFbase\r\n") }],
    } });
  }
  const workSource = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: f.root, projectSnapshotRoot: f.snapshotRoot,
    agentSourceIdentity: { async inspectRepositoryAdmission() { return { state: "ready", repository_id: 123 }; } },
    projectWorkSessionStore: {
      readByAlias: id => id === workItemId ? session : null,
      readArtifact: (_session, ref) => ref === "source-realization.json" ? editor : artifacts.get(ref),
    },
  });
  const socketPath = path.join(f.root, "executor.sock");
  const executorConfig = { executorId: "test-executor", secret: randomBytes(32).toString("hex") };
  const server = createDeliveryArtSourceExecutorServer({ ...executorConfig, adapters: { workSource, lifecycleSource: {} } });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const executor = createDeliveryArtSourceExecutorClient({ ...executorConfig, socketPath, requireSourceLease: true });
  let sourceWritesAllowed = true;
  const binding = {
    project_ref: "project:site", subject: { kind: "delivery", ref: workItemId },
    scope: f.command.scope, setup: f.command.setup, limits: f.command.limits,
  };
  const workSessions = {
    async readRealizationSource(input) {
      assert.equal(input.workItemId, workItemId);
      const latest = editor.attempts.at(-1);
      return latest ? { session_id: session.session_id, operator_draft: latest.operator_draft,
        revision: editor.revision, digest: latest.change_set_digest, change_set: latest.change_set } : null;
    },
    async captureProjectRuntimeSource({ selection }) {
      return executor.executor.run({ caller_id: callerId, operator_id: operatorId, work_item_id: workItemId,
        command_id: selection.command_id, session_id: session.session_id }, () =>
        executor.executor.withSourceLeaseGuard(actual => {
          assert.equal(actual.session_id, session.session_id);
          if (!sourceWritesAllowed) throw new HttpError(403, "lease_expired", "The source lease is closed.");
        }, () => executor.workSource.captureProjectRuntimeSource(session, selection)));
    },
    async withAuthorizedProjectSource(input, callback) {
      assert.equal(input.workItemId, workItemId);
      if (!sourceWritesAllowed) throw new HttpError(403, "lease_expired", "The source lease is closed.");
      return callback();
    },
  };
  // The Platform adapter is a transport double for this real-Git broker test.
  // A separate operating rehearsal must prove the production owner adapter.
  const seen = new Map();
  let sends = 0;
  let forcedObservation = null;
  const platform = {
    async submit(command) {
      sends += 1;
      seen.set(command.operation_id, {
        command_id: command.command_id, operation_id: command.operation_id, scope_digest: command.scope_digest,
        configuration_revision: command.setup.configuration_revision, manifest_digest: command.snapshot.manifest_digest,
        state: "ready", observed_at: now, instance_ref: "instance:example", owner_receipt_ref: "receipt:example",
      });
      throw new Error("Owner completed the effect but the reply was lost.");
    },
    async read(command) { return forcedObservation ?? seen.get(command.operation_id) ?? null; },
  };
  let setup = binding.setup;
  const create = () => createProjectRuntimeCommands({
    root: path.join(f.root, "commands"), delivery: workSessions, platform, clock: () => new Date(now),
    readSetup: async () => ({ ...binding, setup }),
  });
  const broker = create();
  const request = { command_id: "runtime:original", project_ref: binding.project_ref,
    expected_revision: 0, source_revision: now, source_digest: hash("not-yet-saved"),
    configuration_revision: binding.setup.configuration_revision,
  };
  await assert.rejects(broker.accept({ callerId, operatorId, request }), { code: "project_runtime_selection_changed" });
  assert.equal(sends, 0);

  const saved = await save("save:original", "the exact saved page\n");
  request.source_revision = saved.revision;
  request.source_digest = editor.attempts.at(-1).change_set_digest;
  const acknowledgement = await broker.accept({ callerId, operatorId, request });
  const commandKey = { callerId, operatorId, commandId: request.command_id };
  assert.equal(broker.read(commandKey).status, "acknowledged");
  assert.equal(sends, 0, "a retained acknowledgement does not dispatch");
  assert.equal(acknowledgement.scope_revision, 1);
  const manifest = JSON.parse(readFileSync(path.join(f.snapshot(acknowledgement.snapshot), "manifest.json")));
  const index = manifest.files.find(file => file.path === "apps/site/index.txt");
  assert.equal(index.blob_digest, hash("the exact saved page\n"));

  setup = { ...binding.setup, configuration_revision: "setup:changed" };
  await assert.rejects(broker.advance(commandKey), { code: "project_runtime_setup_changed" });
  assert.equal(broker.read(commandKey).status, "acknowledged");
  assert.equal(sends, 0);
  setup = binding.setup;
  const afterLoss = await broker.advance(commandKey);
  assert.equal(afterLoss.status, "unknown");
  assert.equal(afterLoss.observation, null);
  assert.equal(sends, 1);
  await save("save:newer", "unsuitable replacement\n", request.source_digest);
  sourceWritesAllowed = false;
  const reopened = create();
  assert.deepEqual(await reopened.accept({ callerId, operatorId, request }), acknowledgement);
  await assert.rejects(reopened.accept({ callerId, operatorId, request: {
    ...request, source_digest: editor.attempts.at(-1).change_set_digest,
  } }), { code: "project_runtime_command_conflict" });
  assert.throws(() => reopened.read({ ...commandKey, operatorId: "other" }), { code: "project_runtime_command_not_found" });
  assert.equal((await reopened.advance(commandKey)).status, "ready");
  assert.equal(sends, 1, "recovery must read the original operation without another dispatch");
  forcedObservation = { ...seen.get(acknowledgement.operation_id), manifest_digest: hash("another snapshot") };
  await assert.rejects(reopened.advance(commandKey), { code: "project_runtime_observation_mismatch" });
  const unconfirmed = reopened.read(commandKey);
  assert.equal(unconfirmed.status, "unknown");
  assert.equal(unconfirmed.observation, null);
  assert.equal(unconfirmed.last_observation.state, "ready");
  assert.equal(sends, 1);
});

test("Prototype Run uses its composed source facade and Delivery retains the result across source closure", async t => {
  const f = fixture(t);
  const subject = { kind: "prototype", ref: "prototype-request:one" };
  const binding = { project_ref: "project:site", subject, scope: f.command.scope };
  const second = { project_ref: "project:other", subject: { kind: "prototype", ref: "prototype-request:other" },
    scope: { ...binding.scope, project_custody_ref: "custody:other" } };
  const identity = { callerId: "governance-operations-console", operatorId: "operator:a", requestId: subject.ref };
  const selected = savedDraft(f.command, [{ path: "apps/site/index.txt", action: "replace",
    content: "the acknowledged Prototype draft\n", expected_digest: hash("\uFEFFbase\r\n") }]);
  const readySetup = { ...binding, setup: f.command.setup, limits: { max_files: 80, max_bytes: 2_000_000 } };
  const workItemId = "work-item-42";
  const deliveryIdentity = { callerId: identity.callerId, operatorId: identity.operatorId, workItemId };
  const executionBinding = { ...binding, subject: { kind: "delivery", ref: workItemId } };
  const deliverySaved = savedDraft({
    ...f.command, source: { ...f.command.source, session_id: "source-session:delivery" },
  }, [{ path: "apps/site/index.txt", action: "replace",
    content: "the acknowledged Delivery draft\n", expected_digest: hash("\uFEFFbase\r\n") }]);
  const draft = saved => ({ operator_draft: true, session_id: saved.source.session_id,
    revision: saved.saved.revision, digest: saved.source.change_set_digest, change_set: saved.saved.change_set });
  const capture = saved => ({ selection }) => captureSavedProjectSource({ ...saved,
    commandId: selection.command_id, scope: selection.scope, source: selection.source,
    setup: selection.setup, limits: selection.limits });
  let currentSetup = readySetup;
  let leaseCurrent = true;
  let deliveryClosed = false;
  let coveredWorkItems = [workItemId];
  const operations = new Map();
  const withLease = (_input, operation) => {
    if (!leaseCurrent) throw new HttpError(403, "lease_expired", "The source lease is closed.");
    return operation();
  };
  const service = (bindings, operatorId = identity.operatorId) => createProjectRuntime({
    root: f.root, rawBindings: JSON.stringify(bindings),
    operatorBindings: { [identity.callerId]: operatorId },
    prototype: createPrototypeAuthoringFacade({
      operatorBindings: { [identity.callerId]: operatorId },
      realizationService: {
        read: ({ requestId }) => ({ session_id: selected.source.session_id, request_id: requestId, source_request: {} }),
        draft: () => draft(selected),
        captureProjectRuntimeSource: capture(selected),
        withAuthorizedProjectSource: withLease,
      },
    }),
    delivery: {
      read: args => {
        assert.deepEqual(args, { ...deliveryIdentity, operatorId });
        return deliveryClosed
          ? { state: "closed", cleanup_receipt: { closed_by: identity.operatorId } }
          : { state: "source-work", session_id: deliverySaved.source.session_id, covered_work_item_ids: coveredWorkItems };
      },
      readRealizationSource: args => {
        assert.deepEqual(args, { ...deliveryIdentity, kind: "draft" });
        return draft(deliverySaved);
      },
      captureProjectRuntimeSource: capture(deliverySaved),
      withAuthorizedProjectSource: withLease,
    },
    provider: {
      readProjectRuntimeSetup: () => currentSetup,
      submitProjectRuntime: async command => {
        assert.equal(operations.has(command.operation_id), false);
        operations.set(command.operation_id, {
          command_id: command.command_id, operation_id: command.operation_id, scope_digest: command.scope_digest,
          configuration_revision: command.setup.configuration_revision, manifest_digest: command.snapshot.manifest_digest,
          state: "ready", observed_at: "2026-11-28T09:00:00.000Z",
          instance_ref: "instance:site", owner_receipt_ref: "receipt:site",
        });
        throw new Error("lost response after owner dispatch");
      },
      readProjectRuntime: async ({ operation_id }) => operations.get(operation_id),
    },
  });
  const callerSecret = "runtime-test-console";
  const appFor = projectRuntime => createApp({
    config: loadConfig({
      CALLER_ALLOWED_IDS: identity.callerId,
      CALLER_AUTH_SECRETS_JSON: JSON.stringify({ [identity.callerId]: callerSecret }),
      OOS_DELIVERY_WORK_SESSION_CALLER_OPERATOR_BINDINGS_JSON: JSON.stringify({ [identity.callerId]: identity.operatorId }),
    }),
    platformOperationService: { projectRuntime },
  });
  async function request(app, base, suffix, { method = "GET", body, operatorId = identity.operatorId } = {}) {
    const input = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(input, {
      url: base + suffix,
      method,
      headers: { "x-oos-caller-id": identity.callerId, "x-oos-caller-secret": callerSecret,
        "x-oos-operator-id": operatorId, "content-type": "application/json" },
    });
    let status;
    let result;
    await app(input, {
      writeHead(code) { status = code; },
      end(value) { result = JSON.parse(value); },
    });
    return { status, result };
  }
  const runtime = service([binding, second]);
  await assert.rejects(runtime.overview({ ...identity, operatorId: "operator:other" }), { code: "project_runtime_operator_forbidden" });
  assert.deepEqual(await runtime.overview(identity), { project_ref: binding.project_ref, setup: f.command.setup,
    revision: 0, records: [], before: null });

  const command = { command_id: "run:prototype-one", expected_revision: 0, source_revision: selected.saved.revision,
    source_digest: selected.source.change_set_digest, configuration_revision: f.command.setup.configuration_revision };
  await assert.rejects(runtime.run({ ...identity, command: { ...command, source_digest: hash("an unsaved buffer") } }),
    { code: "project_runtime_selection_changed" });
  currentSetup = { ...readySetup, scope: second.scope };
  await assert.rejects(runtime.overview(identity), { code: "project_runtime_setup_mismatch" });
  currentSetup = readySetup;
  assert.equal(operations.size, 0);

  const prototypeApp = appFor(runtime);
  const prototypeBase = `/v1/prototype-source-requests/${encodeURIComponent(subject.ref)}/project-runtime`;
  const firstResponse = await request(prototypeApp, prototypeBase, "/run", { method: "POST", body: command });
  assert.equal(firstResponse.status, 202, JSON.stringify(firstResponse.result));
  const first = firstResponse.result;
  assert.equal(first.status, "unknown");
  assert.equal(first.source_digest, command.source_digest);
  const commandKey = { ...identity, commandId: command.command_id };
  const manifest = JSON.parse(readFileSync(path.join(f.snapshot(first.acknowledgement.snapshot), "manifest.json")));
  assert.equal(manifest.files.find(file => file.path === "apps/site/index.txt").blob_digest,
    hash("the acknowledged Prototype draft\n"));
  await assert.rejects(runtime.reconcile({ ...commandKey, requestId: second.subject.ref }, true),
    { code: "project_runtime_command_not_found" });
  leaseCurrent = false;
  const pending = { ...command, command_id: "run:prototype-undispatched", expected_revision: 1 };
  await assert.rejects(runtime.run({ ...identity, command: pending }), { code: "lease_expired" });
  assert.equal((await runtime.reconcile({ ...identity, commandId: pending.command_id })).status, "acknowledged");
  assert.deepEqual((await runtime.overview({ ...identity, before: 1 })).records, []);

  // Restart with the Platform-reviewed Delivery binding. The private setup
  // and command journal remain in their original directories.
  const delivery = service([executionBinding, second]);
  const deliveryApp = appFor(delivery);
  const deliveryBase = `/v1/delivery-work-items/${workItemId}/work-session/project-runtime`;
  const readDelivery = (suffix, options) => request(deliveryApp, deliveryBase, suffix, options);
  await assert.rejects(delivery.overview(deliveryIdentity), { code: "project_runtime_setup_mismatch" });
  currentSetup = { ...readySetup, subject: executionBinding.subject };
  coveredWorkItems = ["work-item-43"];
  await assert.rejects(delivery.overview(deliveryIdentity), { code: "project_runtime_setup_unavailable" });
  coveredWorkItems = [workItemId];
  const history = await delivery.overview(deliveryIdentity);
  assert.equal(history.revision, 2);
  assert.deepEqual(history.setup, f.command.setup);
  assert.deepEqual(history.records.map(run => run.acknowledgement.command_id), [pending.command_id, command.command_id]);
  assert.deepEqual(await readDelivery(""), { status: 200, result: history });
  assert.equal((await readDelivery("", { operatorId: "operator:b" })).status, 403);
  const deliveryCommandKey = { ...deliveryIdentity, commandId: command.command_id };
  const res = await readDelivery(`/commands/${encodeURIComponent(command.command_id)}`, { method: "POST", body: {} });
  assert.equal(res.status, 200);
  const recovered = res.result;
  assert.equal(recovered.status, "ready");
  assert.deepEqual(recovered.acknowledgement, first.acknowledgement);
  assert.equal(recovered.source_digest, first.source_digest);
  const retired = await delivery.reconcile({ ...deliveryIdentity, commandId: pending.command_id }, true);
  assert.equal(retired.status, "stale");
  assert.equal(operations.size, 1);
  assert.deepEqual((await delivery.overview({ ...deliveryIdentity, before: 2 })).records, [recovered]);

  // A changed repository identity cannot claim the old commands, even with
  // the same storage key and project reference.
  const different = { ...executionBinding, scope: { ...executionBinding.scope, repository_id: 456 } };
  currentSetup = { ...currentSetup, scope: different.scope };
  const changed = service([different, second]);
  assert.deepEqual((await changed.overview(deliveryIdentity)).records, []);
  await assert.rejects(changed.reconcile(deliveryCommandKey), { code: "project_runtime_command_not_found" });
  currentSetup = { ...currentSetup, scope: executionBinding.scope };
  const other = service([executionBinding, second], "operator:b");
  await assert.rejects(other.reconcile({ ...deliveryCommandKey, operatorId: "operator:b" }),
    { code: "project_runtime_command_not_found" });

  const newRun = { ...command, command_id: "run:delivery-one", expected_revision: 2,
    source_revision: deliverySaved.saved.revision, source_digest: deliverySaved.source.change_set_digest };
  await assert.rejects(delivery.run({ ...deliveryIdentity, command: newRun }), { code: "lease_expired" });
  leaseCurrent = true;
  const dispatch = await readDelivery("/run", { method: "POST", body: newRun });
  assert.equal(dispatch.status, 202);
  const delivered = dispatch.result;
  assert.equal(operations.size, 2);
  assert.equal(delivered.source_digest, deliverySaved.source.change_set_digest);
  deliveryClosed = true;
  await assert.rejects(delivery.run({ ...deliveryIdentity, command: { ...newRun, command_id: "run:closed" } }),
    { code: "project_runtime_source_session_closed" });
  assert.equal((await delivery.reconcile({ ...deliveryIdentity, commandId: newRun.command_id }, true)).status, "ready");
  assert.equal((await delivery.overview(deliveryIdentity)).records.length, 3);
  assert.equal(operations.size, 2);
});
