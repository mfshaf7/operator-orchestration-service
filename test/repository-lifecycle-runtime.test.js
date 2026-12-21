import assert from "node:assert/strict";
import test from "node:test";

import { repositoryLifecycleRuntimeActivation } from "../src/repository-lifecycle/contracts.js";
import { loadConfig } from "../src/config.js";
import { approvedLifecycleSource, createRepositoryLifecycleRuntime } from "../src/repository-lifecycle/runtime.js";

test("reviewed repository lifecycle stays off by default and requires local admission", () => {
  const source = repositoryLifecycleRuntimeActivation();
  assert.equal(approvedLifecycleSource(source), true);
  assert.equal(approvedLifecycleSource({...source, enabled: false}), false);
  assert.equal(createRepositoryLifecycleRuntime({ config: { enabled: false } }), null);
  assert.throws(
    () => createRepositoryLifecycleRuntime({ config: { enabled: true } }),
    (error) => error.code === "repository_lifecycle_runtime_not_admitted",
  );
  assert.throws(
    () => createRepositoryLifecycleRuntime({config: {
      enabled: true, profile: "dev-integration", stateRoot: "/unused",
    }}),
    (error) => error.code === "repository_connection_not_ready",
  );
});

test("repository lifecycle configuration has separate provider identity and no secret defaults", () => {
  const config = loadConfig({
    OOS_REPOSITORY_LIFECYCLE_STATE_ROOT: "/tmp/repository-lifecycle-state",
    WGCF_REPOSITORY_LIFECYCLE_BASE_URL: "http://wgcf.local",
    OOS_REPOSITORY_LIFECYCLE_INSTALLATION_TOKEN: "lifecycle-token",
  }).repositoryLifecycle;
  assert.equal(config.enabled, false);
  assert.equal(config.stateRoot, "/tmp/repository-lifecycle-state");
  assert.equal(config.wgcfBaseUrl, "http://wgcf.local");
  assert.equal(config.providerInstallationToken, "lifecycle-token");
  assert.equal(config.providerSandbox, false);
});

test("independent history never enables writes or invents an empty store", async () => {
  const history = createRepositoryLifecycleRuntime({config:{enabled:false, historyEnabled:true,
    stateRoot:"/nonexistent/no-lifecycle-store"}});
  assert.equal(history.execute, undefined);
  assert.equal(history.review, undefined);
  await assert.rejects(history.projectRepository({provider:"github",provider_repository_id:"3"}),
    {code:"repository_lifecycle_history_unavailable"});
});

test("provisioning approval cannot enable lifecycle actions", () => {
  const activation = {
    enabled: true, allowed_runtime_profile: "dev-integration",
    active_capabilities: ["archive-provider", "unarchive-provider"],
    security_review: {
      repo: "security-architecture", decision: "approved-with-findings",
      path: "docs/reviews/components/2026-12-21-repository-lifecycle.md",
      commit: "1".repeat(40), content_sha256: "2".repeat(64),
    },
  };
  assert.equal(approvedLifecycleSource(activation), true);
  assert.equal(approvedLifecycleSource({...activation, enabled: false}), false);
  assert.equal(approvedLifecycleSource({...activation, allowed_runtime_profile: "prod"}), false);
  assert.equal(approvedLifecycleSource({...activation, active_capabilities: ["provision-new"]}), false);
  assert.equal(approvedLifecycleSource({...activation, security_review: {}}), false);
});
