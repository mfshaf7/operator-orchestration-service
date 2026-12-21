import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { bindPublishedBranch } from "../src/delivery-art/source-retirement.js";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { instanceSourceLocation, sourceWorktreeRelativePath } from "../src/instance-records/source-location.js";
import { createDeliveryArtWorkSessionRuntimeStore } from "../src/delivery-art/work-session-runtime.js";
import { createDeliveryArtWorkSessionSourceAdapter } from "../src/delivery-art/work-session-cli-adapters.js";
import { createDeliveryArtWorkSessionResourceRetirementController } from "../src/delivery-art/work-session-resource-retirement-controller.js";
import {
  validateDeliveryArtWorkSessionArchitectureSupersessionReceipt,
  validateDeliveryArtWorkSession,
  validateDeliveryArtWorkSessionDecision,
  validateDeliveryArtWorkSessionRecoveryReceipt,
} from "../src/delivery-art/work-session.js";
import { createDeliveryArtWorkSessionStore } from "../src/delivery-art/work-session-store.js";
import {
  completeDeliveryArtWorkSessionCleanup,
  createDeliveryArtWorkSessionCleanupReceipt,
  createDeliveryArtWorkSessionResourceManifest,
  prepareDeliveryArtWorkSessionCleanup,
  recordDeliveryArtWorkSessionResourceOutcome,
  startDeliveryArtWorkSessionCleanup,
  validateDeliveryArtWorkSessionCleanupReceipt,
  validateDeliveryArtWorkSessionResourceManifest,
} from "../src/delivery-art/work-session-resource-retirement.js";

function git(cwd, args) {
  return String(execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })).trim();
}

async function repositoryFixture(t, {
  deliveryId = "delivery-958",
  id = "delivery-958-work-item-968",
  prepareWorkspace = true,
} = {}) {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "oos-retirement-git-"));
  t.after(() => rm(workspaceRoot, { force: true, recursive: true }));
  const remoteRoot = path.join(workspaceRoot, "remote.git");
  const repoRoot = path.join(workspaceRoot, "operator-orchestration-service");
  await mkdir(remoteRoot, { recursive: true });
  git(remoteRoot, ["init", "--bare"]);
  git(workspaceRoot, ["clone", remoteRoot, repoRoot]);
  git(repoRoot, ["config", "user.email", "retirement@example.invalid"]);
  git(repoRoot, ["config", "user.name", "Retirement Test"]);
  await writeFile(path.join(repoRoot, "README.md"), "base\n", "utf8");
  git(repoRoot, ["add", "README.md"]);
  git(repoRoot, ["commit", "-m", "base"]);
  git(repoRoot, ["branch", "-M", "main"]);
  git(repoRoot, ["push", "--set-upstream", "origin", "main"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  const session = {
    session_id: `work-session:${deliveryId}:${id}`,
    delivery_id: deliveryId,
    landing_unit_id: id,
    owner_repo: "operator-orchestration-service",
    operator: { id: "operator:workspace-owner" },
    landing_unit: {
      base_commit: baseCommit,
      base_ref: "origin/main",
      branch: "feature/968-work-session-resource-retirement",
    },
  };
  const adapter = createDeliveryArtWorkSessionSourceAdapter({ workspaceRoot, retirementRoot: path.join(workspaceRoot, "executor") });
  const ownership = prepareWorkspace ? await adapter.ensureOwnedWorktree(session) : null;
  return { adapter, ownership, remoteRoot, repoRoot, session, workspaceRoot };
}

function publication(session, head) {
  const body = {
    action: "publish-exact-source", remote_branch_created: true, pushed_head: head,
    session_id: session.session_id, owner_repo: session.owner_repo,
    landing_unit_id: session.landing_unit_id, branch: session.landing_unit.branch,
    fetched_base: session.landing_unit.base_commit,
    pull_request: { head_commit: head, url: "https://example.test/operator-orchestration-service/pull/968" },
  };
  return { ...body, state: "published", receipt_digest: canonicalDigest(body) };
}

async function mergeFixtureBranch(fixture) {
  const worktree = fixture.ownership.path;
  await writeFile(path.join(worktree, "resource-retirement.txt"), "owned\n", "utf8");
  git(worktree, ["add", "resource-retirement.txt"]);
  git(worktree, ["commit", "-m", "add owned resource"]);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  git(worktree, ["push", "--set-upstream", "origin", fixture.session.landing_unit.branch]);
  if (fixture.ownership.resources) {
    fixture.ownership.resources = bindPublishedBranch(fixture.ownership.resources, fixture.session, publication(fixture.session, head));
  }
  git(fixture.repoRoot, ["merge", "--ff-only", fixture.session.landing_unit.branch]);
  git(fixture.repoRoot, ["push", "origin", "main"]);
  return {
    head_commit: head,
    merge_commit: head,
    state: "merged",
    url: "https://example.test/operator-orchestration-service/pull/968",
  };
}

async function squashMergeFixtureBranch(
  fixture,
  { extraChange = false, rebaseOnAdvancedBase = false, reviewedBytes = 0 } = {},
) {
  const worktree = fixture.ownership.path;
  const reviewedContent = reviewedBytes > 0
    ? `${"x".repeat(reviewedBytes)}\n`
    : "owned\n";
  await writeFile(
    path.join(worktree, "resource-retirement.txt"),
    reviewedContent,
    "utf8",
  );
  git(worktree, ["add", "resource-retirement.txt"]);
  git(worktree, ["commit", "-m", "add owned resource"]);
  let head = git(worktree, ["rev-parse", "HEAD"]);
  git(worktree, ["push", "--set-upstream", "origin", fixture.session.landing_unit.branch]);
  fixture.ownership.resources = bindPublishedBranch(fixture.ownership.resources, fixture.session, publication(fixture.session, head));

  await writeFile(path.join(fixture.repoRoot, "unrelated.txt"), "base moved\n", "utf8");
  git(fixture.repoRoot, ["add", "unrelated.txt"]);
  git(fixture.repoRoot, ["commit", "-m", "advance base independently"]);
  if (rebaseOnAdvancedBase) {
    git(worktree, ["rebase", "main"]);
    head = git(worktree, ["rev-parse", "HEAD"]);
    git(worktree, ["push", "--force-with-lease", "origin", fixture.session.landing_unit.branch]);
  }
  git(fixture.repoRoot, ["merge", "--squash", fixture.session.landing_unit.branch]);
  if (extraChange) {
    await writeFile(path.join(fixture.repoRoot, "unexpected.txt"), "not reviewed\n", "utf8");
    git(fixture.repoRoot, ["add", "unexpected.txt"]);
  }
  git(fixture.repoRoot, ["commit", "-m", "squash owned resource"]);
  const mergeCommit = git(fixture.repoRoot, ["rev-parse", "HEAD"]);
  git(fixture.repoRoot, ["push", "origin", "main"]);
  return {
    head_commit: head,
    merge_commit: mergeCommit,
    state: "merged",
    url: "https://example.test/operator-orchestration-service/pull/968",
  };
}

test("resource manifests reject unsafe paths and inferred deletion authority", async (t) => {
  const fixture = await repositoryFixture(t);
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });
  assert.equal(validateDeliveryArtWorkSessionResourceManifest(manifest).valid, true);

  const traversal = structuredClone(manifest);
  traversal.resources[0].locator.workspace_relative_path = "../outside";
  assert.equal(
    validateDeliveryArtWorkSessionResourceManifest(traversal).valid,
    false,
  );

  const inferred = structuredClone(manifest);
  inferred.resources[0].ownership_provenance = "ambiguous";
  assert.equal(
    validateDeliveryArtWorkSessionResourceManifest(inferred).valid,
    false,
  );
});

test("recovery generations remain valid through resource cleanup", async (t) => {
  const fixture = await repositoryFixture(t);
  const session = structuredClone(fixture.session);
  session.session_id = `${session.session_id}:r1`;
  const resources = fixture.ownership.resources.map((resource) => ({
    ...structuredClone(resource),
    locator: {
      ...structuredClone(resource.locator),
      ownership_marker: session.session_id,
    },
    outcome: resource.ownership_provenance === "session-created" ? "removed" : "retained",
  }));
  let manifest = createDeliveryArtWorkSessionResourceManifest({
    resources,
    session,
  });
  manifest = {
    ...manifest,
    cleanup: {
      state: "complete",
      close_intent: true,
      attempt: 1,
      last_error: null,
    },
  };

  assert.equal(validateDeliveryArtWorkSessionResourceManifest(manifest).valid, true);
  const receipt = createDeliveryArtWorkSessionCleanupReceipt({
    closedBy: "operator:workspace-owner",
    manifest,
    protectedEvidenceRefs: ["openproject://work_packages/1107"],
  });
  assert.equal(validateDeliveryArtWorkSessionCleanupReceipt(receipt).valid, true);
  assert.equal(receipt.session_id, session.session_id);
});

test("real Git retirement for an approved plan group resumes without repeating deletion", async (t) => {
  const fixture = await repositoryFixture(t, {
    deliveryId: "delivery-1384",
    id: "landing-unit:1384-source-command-foundation",
    prepareWorkspace: false,
  });
  const session = {
    ...fixture.session,
    artifacts: { resource_manifest_file: "artifacts/resources.json" },
  };
  const env = { OOS_ART_WORK_STATE_ROOT: path.join(fixture.workspaceRoot, "coordination") };
  const store = createDeliveryArtWorkSessionRuntimeStore({ env });
  const retirement = createDeliveryArtWorkSessionResourceRetirementController({
    sourceAdapter: fixture.adapter,
    store,
  });
  const worktree = await retirement.ensureTrackedWorktree(session);
  let manifest = store.readResourceManifest(session);
  assert.deepEqual(manifest.resources.map(resource => resource.ownership_provenance), ["session-created", "session-created", "ambiguous"]);
  assert.equal(manifest.session_id, session.session_id);
  assert.equal(manifest.landing_unit_id, session.landing_unit_id);
  const reopened = createDeliveryArtWorkSessionRuntimeStore({ env });
  assert.deepEqual(reopened.readResourceManifest(session), manifest);
  const pullRequest = await mergeFixtureBranch({ ...fixture, ownership: { path: worktree } });
  retirement.recordPublication(session, publication(session, pullRequest.head_commit));
  manifest = reopened.readResourceManifest(session);
  assert.equal(manifest.resources[2].ownership_provenance, "session-created");
  let resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  manifest = prepareDeliveryArtWorkSessionCleanup({ manifest, resources });
  assert.equal(manifest.cleanup.state, "ready");
  manifest = startDeliveryArtWorkSessionCleanup(manifest);

  const worktreeResource = manifest.resources.find(
    (resource) => resource.resource_type === "git-worktree",
  );
  await fixture.adapter.retireResource({
    pullRequest,
    resource: worktreeResource,
    session: fixture.session,
  });
  assert.equal(existsSync(worktree), false);

  // Simulate process loss after deletion but before its outcome was persisted.
  resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  assert.equal(
    resources.find((resource) => resource.resource_type === "git-worktree").outcome,
    "removed",
  );
  manifest = prepareDeliveryArtWorkSessionCleanup({ manifest, resources });
  manifest = startDeliveryArtWorkSessionCleanup(manifest);
  for (const resource of manifest.resources.filter(
    (entry) => entry.outcome === "eligible",
  )) {
    await fixture.adapter.retireResource({
      pullRequest,
      resource,
      session: fixture.session,
    });
    manifest = recordDeliveryArtWorkSessionResourceOutcome({
      manifest,
      outcome: "removed",
      resourceId: resource.resource_id,
    });
  }
  manifest = completeDeliveryArtWorkSessionCleanup(manifest);
  const receipt = createDeliveryArtWorkSessionCleanupReceipt({
    closedBy: "operator:workspace-owner",
    manifest,
    protectedEvidenceRefs: ["openproject://work_packages/968"],
  });

  assert.equal(receipt.outcome, "complete");
  assert.equal(
    git(fixture.repoRoot, ["branch", "--list", fixture.session.landing_unit.branch]),
    "",
  );
  assert.equal(
    git(fixture.repoRoot, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${fixture.session.landing_unit.branch}`,
    ]),
    "",
  );
});

test("exact squash merge evidence makes the reviewed local branch eligible", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await squashMergeFixtureBranch(fixture);
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "eligible");
  assert.equal(localBranch.locator.expected_head_commit, pullRequest.head_commit);
  assert.equal(
    resources.every((resource) => resource.outcome === "eligible"),
    true,
  );
});

test("exact squash merge cleanup accepts a reviewed head rebased onto a descendant base", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await squashMergeFixtureBranch(fixture, {
    rebaseOnAdvancedBase: true,
  });
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "eligible");
  assert.equal(localBranch.locator.expected_head_commit, pullRequest.head_commit);
});

test("rebased squash cleanup rejects a derived base outside the recorded ancestry", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await squashMergeFixtureBranch(fixture, {
    rebaseOnAdvancedBase: true,
  });
  const session = structuredClone(fixture.session);
  session.landing_unit.base_commit = pullRequest.merge_commit;
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session,
  });

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "blocked");
  assert.match(localBranch.last_error, /does not descend from the recorded session base/);
});

test("exact squash merge evidence supports a reviewed diff over one MiB", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await squashMergeFixtureBranch(fixture, {
    reviewedBytes: 1_200_000,
  });
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "eligible");
  assert.equal(localBranch.locator.expected_head_commit, pullRequest.head_commit);
});

test("squash merge with unreviewed changes remains blocked", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await squashMergeFixtureBranch(fixture, {
    extraChange: true,
  });
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "blocked");
  assert.equal(localBranch.locator.expected_head_commit, pullRequest.head_commit);
  assert.match(localBranch.last_error, /does not preserve the exact reviewed branch change/);
});

test("squash cleanup fails closed without a landed single-parent merge commit", async (t) => {
  const fixture = await repositoryFixture(t);
  const landedPullRequest = await squashMergeFixtureBranch(fixture);
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  for (const testCase of [
    {
      expected: /requires exact merged pull-request evidence/,
      merge_commit: null,
      name: "missing merge commit",
    },
    {
      expected: /merge commit is not present in the recorded base/,
      merge_commit: landedPullRequest.head_commit,
      name: "unlanded merge commit",
    },
  ]) {
    const resources = await fixture.adapter.planResourceRetirement({
      manifest,
      pullRequest: {
        ...landedPullRequest,
        merge_commit: testCase.merge_commit,
      },
      session: fixture.session,
    });
    const localBranch = resources.find(
      (resource) => resource.resource_type === "git-local-branch",
    );

    assert.equal(localBranch.outcome, "blocked", testCase.name);
    assert.match(localBranch.last_error, testCase.expected, testCase.name);
  }

  git(fixture.repoRoot, ["checkout", "-b", "unrelated-merge-parent", "HEAD^"]);
  await writeFile(path.join(fixture.repoRoot, "merge-parent.txt"), "unrelated\n", "utf8");
  git(fixture.repoRoot, ["add", "merge-parent.txt"]);
  git(fixture.repoRoot, ["commit", "-m", "add unrelated merge parent"]);
  git(fixture.repoRoot, ["checkout", "main"]);
  git(fixture.repoRoot, ["merge", "--no-ff", "unrelated-merge-parent", "-m", "merge unrelated change"]);
  const mergeCommit = git(fixture.repoRoot, ["rev-parse", "HEAD"]);
  git(fixture.repoRoot, ["push", "origin", "main"]);

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest: {
      ...landedPullRequest,
      merge_commit: mergeCommit,
    },
    session: fixture.session,
  });
  const localBranch = resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  assert.equal(localBranch.outcome, "blocked");
  assert.match(localBranch.last_error, /requires a single-parent squash merge commit/);
});

test("resource retirement relocates outside its managed worktree before planning deletion", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(fixture);
  let currentDirectory = fixture.ownership.path;
  const adapter = createDeliveryArtWorkSessionSourceAdapter({
    changeDirectory(target) {
      currentDirectory = target;
    },
    currentDirectory() {
      return currentDirectory;
    },
    workspaceRoot: fixture.workspaceRoot,
    retirementRoot: path.join(fixture.workspaceRoot, "executor"),
  });
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });

  const blockedResources = await adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  assert.equal(
    blockedResources.find((resource) => resource.resource_type === "git-worktree")
      .last_error,
    "worktree is active for the current process",
  );

  const handoff = await adapter.prepareResourceRetirementExecution(fixture.session);
  assert.deepEqual(handoff, { relocated: true });
  assert.equal(currentDirectory, fixture.repoRoot);

  const resources = await adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  assert.equal(
    resources.find((resource) => resource.resource_type === "git-worktree").outcome,
    "eligible",
  );
});

test("dirty worktree blocks the whole cleanup plan before any deletion", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(fixture);
  await writeFile(path.join(fixture.ownership.path, "dirty.txt"), "dirty\n", "utf8");
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });
  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const planned = prepareDeliveryArtWorkSessionCleanup({ manifest, resources });

  assert.equal(planned.cleanup.state, "blocked");
  assert.match(planned.cleanup.last_error, /uncommitted changes/);
  assert.equal(existsSync(fixture.ownership.path), true);
  assert.notEqual(
    git(fixture.repoRoot, ["branch", "--list", fixture.session.landing_unit.branch]),
    "",
  );
  assert.notEqual(
    git(fixture.repoRoot, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${fixture.session.landing_unit.branch}`,
    ]),
    "",
  );
});

test("cleanup refuses ignored files, including when Git hides untracked files", async t => {
  const f = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(f);
  git(f.repoRoot, ["config", "status.showUntrackedFiles", "no"]);
  await writeFile(path.join(f.repoRoot, ".git/info/exclude"), "local-notes\n");
  await writeFile(path.join(f.ownership.path, "local-notes"), "unique work");
  const input = { session: f.session, manifest: f.ownership, pullRequest };
  const plan = await f.adapter.planResourceRetirement(input);
  assert.equal(plan[0].outcome, "blocked");
  await assert.rejects(f.adapter.retireResource({ ...input, resource: f.ownership.resources[0] }), /ignored/);
  assert.ok(existsSync(path.join(f.ownership.path, "local-notes")));
});

test("inconsistent Git and filesystem state or a failed branch read cannot prove absence", async t => {
  const f = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(f);
  const adapter = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: f.workspaceRoot,
    execFileSyncImpl(executable, args, options) {
      if (args[0] === "worktree" && args[1] === "list") return "";
      if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("read failed");
      return execFileSync(executable, args, options);
    },
  });
  const input = { session: f.session, manifest: f.ownership, pullRequest };
  const [worktree, local] = await adapter.planResourceRetirement(input);
  assert.equal(worktree.outcome, "blocked");
  assert.equal(local.outcome, "blocked");
  assert.equal(existsSync(f.ownership.path), true);
  await rm(f.ownership.path, { recursive: true });
  assert.equal((await f.adapter.planResourceRetirement(input))[0].outcome, "blocked");
});

test("unproven branch publication is retained and a recreated remote cannot be retired twice", async t => {
  const f = await repositoryFixture(t);
  const unproven = structuredClone(f.ownership.resources);
  const pullRequest = await mergeFixtureBranch(f);
  const input = { session: f.session, pullRequest };
  const proof = publication(f.session, pullRequest.head_commit);
  assert.equal(bindPublishedBranch(unproven, f.session, { ...proof, branch: "wrong" }), unproven);
  const unknown = (await f.adapter.planResourceRetirement({ ...input, manifest: { resources: unproven } }))[2];
  assert.equal(unknown.outcome, "retained");
  const remote = f.ownership.resources[2];
  await f.adapter.retireResource({ ...input, resource: remote });
  const removed = (await f.adapter.planResourceRetirement({ ...input, manifest: f.ownership }))[2];
  assert.equal(removed.outcome, "removed");
  git(f.repoRoot, ["push", "origin", f.session.landing_unit.branch]);
  // Old plan on disk, e.g. Git succeeded and its caller lost the reply.
  const reopened = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: f.workspaceRoot, retirementRoot: path.join(f.workspaceRoot, "executor"),
  });
  const [uncertain] = await reopened.planResourceRetirement({ ...input, manifest: { resources: [remote] } });
  assert.equal(uncertain.outcome, "blocked");
  await assert.rejects(reopened.retireResource({ ...input, resource: remote }), /previous removal/i);
  const [replay] = await f.adapter.planResourceRetirement({ ...input, manifest: { resources: [removed] } });
  assert.deepEqual(replay, removed);
  await f.adapter.retireResource({ ...input, resource: replay });
  assert.equal(git(f.repoRoot, ["ls-remote", "--heads", "origin", f.session.landing_unit.branch]).split(/\s+/)[0], pullRequest.head_commit);
});

test("a lost acknowledgement and a reused local name cannot repeat a removal", async t => {
  const f = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(f);
  const input = { session: f.session, pullRequest };
  const [worktree, branch] = f.ownership.resources;
  for (const resource of [worktree, branch]) {
    await f.adapter.retireResource({ ...input, resource });
  }
  git(f.repoRoot, ["worktree", "add", "-b", f.session.landing_unit.branch, f.ownership.path, pullRequest.head_commit]);
  const reopened = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: f.workspaceRoot, retirementRoot: path.join(f.workspaceRoot, "executor"),
  });
  const plan = await reopened.planResourceRetirement({ ...input, manifest: f.ownership });
  for (const resource of [worktree, branch]) {
    assert.match(plan.find(entry => entry.resource_id === resource.resource_id).last_error, /previous removal/i);
    await assert.rejects(reopened.retireResource({ ...input, resource }), /previous removal/i);
  }
  assert.equal(git(f.ownership.path, ["rev-parse", "HEAD"]), pullRequest.head_commit);
});

test("retirement cannot proceed if the private attempt record cannot be created", async t => {
  const f = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(f);
  const args = {session: f.session, pullRequest, resource: f.ownership.resources[0]};
  const invalid = path.join(f.workspaceRoot, "invalid-state");
  await symlink(f.repoRoot, invalid, "dir");
  for (const retirementRoot of [invalid, null]) {
    const source = createDeliveryArtWorkSessionSourceAdapter({workspaceRoot:f.workspaceRoot, retirementRoot});
    await assert.rejects(source.retireResource(args), /private/i);
    assert.ok(existsSync(f.ownership.path));
  }
});

test("remote inspection failure blocks cleanup instead of claiming removal", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(fixture);
  const manifest = createDeliveryArtWorkSessionResourceManifest({
    resources: fixture.ownership.resources,
    session: fixture.session,
  });
  git(fixture.repoRoot, [
    "config",
    "remote.origin.url",
    path.join(fixture.workspaceRoot, "missing-remote.git"),
  ]);

  const resources = await fixture.adapter.planResourceRetirement({
    manifest,
    pullRequest,
    session: fixture.session,
  });
  const planned = prepareDeliveryArtWorkSessionCleanup({ manifest, resources });

  assert.equal(planned.cleanup.state, "blocked");
  assert.match(planned.cleanup.last_error, /resource inspection failed/);
  assert.equal(existsSync(fixture.ownership.path), true);
});

test("remote branch retirement preserves a head that changes after inspection", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(fixture);
  const competitor = path.join(fixture.workspaceRoot, "competitor");
  git(fixture.workspaceRoot, ["clone", fixture.remoteRoot, competitor]);
  git(competitor, ["config", "user.email", "competitor@example.invalid"]);
  git(competitor, ["config", "user.name", "Competing Writer"]);
  git(competitor, [
    "checkout",
    "-b",
    fixture.session.landing_unit.branch,
    `origin/${fixture.session.landing_unit.branch}`,
  ]);
  await writeFile(path.join(competitor, "competing.txt"), "newer head\n", "utf8");
  git(competitor, ["add", "competing.txt"]);
  git(competitor, ["commit", "-m", "advance remote head"]);
  const competingHead = git(competitor, ["rev-parse", "HEAD"]);
  let raced = false;
  const racingAdapter = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: fixture.workspaceRoot,
    retirementRoot: path.join(fixture.workspaceRoot, "executor"),
    execFileSyncImpl(executable, args, options) {
      if (!raced && args[0] === "push" && args.includes("--delete")) {
        raced = true;
        git(competitor, ["push", "origin", fixture.session.landing_unit.branch]);
      }
      return execFileSync(executable, args, options);
    },
  });
  const remoteResource = fixture.ownership.resources.find(
    (resource) => resource.resource_type === "git-remote-branch",
  );

  await assert.rejects(
    racingAdapter.retireResource({
      pullRequest,
      resource: remoteResource,
      session: fixture.session,
    }),
    /stale info/,
  );
  assert.equal(raced, true);
  assert.equal(
    git(fixture.repoRoot, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${fixture.session.landing_unit.branch}`,
    ]).split(/\s+/)[0],
    competingHead,
  );
});

test("local branch retirement preserves a head that changes after inspection", async (t) => {
  const fixture = await repositoryFixture(t);
  const pullRequest = await mergeFixtureBranch(fixture);
  const worktreeResource = fixture.ownership.resources.find(
    (resource) => resource.resource_type === "git-worktree",
  );
  await fixture.adapter.retireResource({
    pullRequest,
    resource: worktreeResource,
    session: fixture.session,
  });
  const competingHead = git(fixture.repoRoot, [
    "commit-tree",
    `${pullRequest.head_commit}^{tree}`,
    "-p",
    pullRequest.head_commit,
    "-m",
    "advance local head",
  ]);
  let raced = false;
  const racingAdapter = createDeliveryArtWorkSessionSourceAdapter({
    workspaceRoot: fixture.workspaceRoot,
    retirementRoot: path.join(fixture.workspaceRoot, "executor"),
    execFileSyncImpl(executable, args, options) {
      if (!raced && args[0] === "update-ref" && args[1] === "-d") {
        raced = true;
        git(fixture.repoRoot, [
          "update-ref",
          `refs/heads/${fixture.session.landing_unit.branch}`,
          competingHead,
          pullRequest.head_commit,
        ]);
      }
      return execFileSync(executable, args, options);
    },
  });
  const localBranchResource = fixture.ownership.resources.find(
    (resource) => resource.resource_type === "git-local-branch",
  );

  await assert.rejects(
    racingAdapter.retireResource({
      pullRequest,
      resource: localBranchResource,
      session: fixture.session,
    }),
    /cannot lock ref/,
  );
  assert.equal(raced, true);
  assert.equal(
    git(fixture.repoRoot, [
      "rev-parse",
      `refs/heads/${fixture.session.landing_unit.branch}`,
    ]),
    competingHead,
  );
});

test("resource manifests accept the configured installation worktree and reject other namespaces", async (t) => {
  const fixture = await repositoryFixture(t);
  const instanceId = "installation:source-retirement";
  const session = { ...fixture.session, artifacts: { resource_manifest_file: "artifacts/resources.json" } };
  const env = { OOS_ART_WORK_STATE_ROOT: path.join(fixture.workspaceRoot, "coordination") };
  const store = createDeliveryArtWorkSessionRuntimeStore({ env: { ...env, OOS_INSTANCE_ID: instanceId } });
  const manifest = createDeliveryArtWorkSessionResourceManifest({ resources: fixture.ownership.resources, session });
  const resource = manifest.resources.find(entry => entry.resource_type === "git-worktree");
  const original = resource.locator.workspace_relative_path;
  const location = id => instanceSourceLocation(fixture.workspaceRoot, {
    owner_repo: session.owner_repo,
    canonical_authority: { kind: "internal-instance-record", instance_id: id, record_id: `repo:${session.owner_repo}` },
  });

  assert.deepEqual(store.writeResourceManifest(session, manifest), manifest);
  resource.locator.workspace_relative_path = sourceWorktreeRelativePath(original, location(instanceId));
  assert.deepEqual(store.writeResourceManifest(session, manifest), manifest);
  assert.deepEqual(store.readResourceManifest(session), manifest);

  const otherStore = createDeliveryArtWorkSessionRuntimeStore({ env: { ...env, OOS_INSTANCE_ID: "installation:other" } });
  const legacyStore = createDeliveryArtWorkSessionRuntimeStore({ env });
  for (const wrongStore of [otherStore, legacyStore]) {
    assert.throws(() => wrongStore.readResourceManifest(session), { code: "delivery_art_work_session_resource_manifest_mismatch" });
  }
  const otherUnit = structuredClone(manifest);
  otherUnit.resources.find(entry => entry.resource_type === "git-worktree").locator.workspace_relative_path += "-another-unit";
  assert.throws(() => store.writeResourceManifest(session, otherUnit), { code: "delivery_art_work_session_resource_manifest_mismatch" });
  assert.deepEqual(store.readResourceManifest(session), manifest);
});

test("managed session state is removable only below its owned allowlist", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-retirement-state-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = createDeliveryArtWorkSessionStore({
    root,
    validateArchitectureSupersessionReceipt:
      validateDeliveryArtWorkSessionArchitectureSupersessionReceipt,
    validateCleanupReceipt: validateDeliveryArtWorkSessionCleanupReceipt,
    validateDecision: validateDeliveryArtWorkSessionDecision,
    validateRecoveryReceipt: validateDeliveryArtWorkSessionRecoveryReceipt,
    validateResourceManifest: validateDeliveryArtWorkSessionResourceManifest,
    validateSession: validateDeliveryArtWorkSession,
  });
  const session = {
    session_id: "work-session:delivery-958:delivery-958-work-item-968",
  };
  const managedRoot = store.managedStateRoot(session);
  await mkdir(path.join(managedRoot, "cache"), { recursive: true });
  await writeFile(
    path.join(managedRoot, ".ownership.json"),
    `${JSON.stringify({ session_id: session.session_id })}\n`,
    "utf8",
  );
  const resource = {
    resource_id: "resource:managed-state:operator-orchestration-service",
    resource_type: "managed-session-state",
    ownership_provenance: "session-created",
    retention_class: "retire-on-terminal-close",
    outcome: "pending",
    locator: {
      kind: "managed-session-state",
      relative_path: path.relative(root, managedRoot).split(path.sep).join("/"),
      ownership_marker: session.session_id,
    },
    last_error: null,
  };

  assert.equal(store.inspectManagedResource(session, resource).outcome, "eligible");
  store.retireManagedResource(session, resource);
  assert.equal(existsSync(managedRoot), false);
  const unrelated = path.join(root, "other");
  await mkdir(unrelated);
  await writeFile(path.join(unrelated, ".ownership.json"), JSON.stringify({ session_id: session.session_id }));
  await symlink(unrelated, managedRoot, "dir");
  assert.equal(store.inspectManagedResource(session, resource).outcome, "blocked");
  assert.throws(() => store.retireManagedResource(session, resource), { code: "delivery_art_work_session_managed_state_not_eligible" });
  assert.ok(existsSync(path.join(unrelated, ".ownership.json")));
  await rm(managedRoot);
  await mkdir(managedRoot);
  await writeFile(path.join(managedRoot, ".ownership.json"), JSON.stringify({ session_id: session.session_id }));
  assert.throws(() => store.retireManagedResource(session, resource), /previous removal/i);
  store.retireManagedResource(session, { ...resource, outcome: "removed" });
  assert.ok(existsSync(managedRoot));

  const outside = structuredClone(resource);
  outside.locator.relative_path = "sessions/unowned";
  assert.equal(store.inspectManagedResource(session, outside).outcome, "blocked");
});

test("receipt replay repairs its alias index before active session removal", async () => {
  const session = {
    session_id: "work-session:delivery-958:delivery-958-work-item-968",
  };
  const receipt = { receipt_id: `cleanup-receipt:${session.session_id}` };
  const archive = { cleanup: { state: "complete" } };
  let indexRepaired = false;
  let sessionRemoved = false;
  const retirement = createDeliveryArtWorkSessionResourceRetirementController({
    sourceAdapter: {
      async ensureOwnedWorktree() {},
      async inspectResourceOwnership() {},
      async planResourceRetirement() {},
      async prepareResourceRetirementExecution() {},
      async resolveWorktree() {},
      async retireResource() {},
    },
    store: {
      inspectManagedResource() {},
      readArtifact() {},
      readCleanupReceiptByAlias() {},
      readBySessionId() { return session; },
      readCleanupManifestBySessionId() { return archive; },
      readCleanupReceiptBySessionId() {
        return receipt;
      },
      readResourceManifest() {},
      removeSession() {
        assert.equal(indexRepaired, true);
        sessionRemoved = true;
      },
      retireManagedResource() {},
      writeCleanupReceipt(_session, value) {
        assert.equal(value, receipt);
        indexRepaired = true;
        return value;
      },
      writeCleanupManifest(_session, value) { assert.equal(value, archive); },
      writeResourceManifest() {},
      writeSession() {},
    },
  });

  const result = await retirement.retire({ pullRequest: null, session });

  assert.equal(result.receipt, receipt);
  assert.equal(sessionRemoved, true);
});
