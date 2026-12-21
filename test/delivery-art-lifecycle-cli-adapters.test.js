import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "../test-fixtures/temporary-directory.js";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runArtCliCommand } from "../src/art-cli.js";
import { createDeliveryArtLifecycleCliAdapters } from "../src/delivery-art/lifecycle-cli-adapters.js";
import { projectDeliveryArtOwnerEvidence } from "../src/delivery-art/review-evidence-acquisition.js";

const branch = "codex/art-819-delivery-art-lifecycle-reconcile";
const baseCommit = "1".repeat(40);
const headCommit = "2".repeat(40);

function commandStub(command, args) {
  const key = `${command} ${args.join(" ")}`;
  const outputs = new Map([
    ["git rev-parse --abbrev-ref HEAD", `${branch}\n`],
    ["git rev-parse origin/main", `${baseCommit}\n`],
    [`git rev-parse ${baseCommit}`, `${baseCommit}\n`],
    ["git rev-parse HEAD", `${headCommit}\n`],
    [`git diff --name-only ${baseCommit}...${headCommit}`, "src/a.js\ntest/a.test.js\n"],
    ["git status --porcelain", ""],
    [`git merge-base --is-ancestor ${baseCommit} ${headCommit}`, ""],
    [`git rev-parse --verify refs/remotes/origin/${branch}`, `${headCommit}\n`],
    [
      `gh pr list --head ${branch} --state all --limit 1 --json state,isDraft,url,headRefOid,baseRefName,mergeCommit`,
      JSON.stringify([{
        baseRefName: "main",
        headRefOid: headCommit,
        isDraft: false,
        mergeCommit: null,
        state: "OPEN",
        url: "https://github.com/example/repo/pull/1",
      }]),
    ],
  ]);
  if (!outputs.has(key)) {
    throw new Error(`unexpected command: ${key}`);
  }
  return outputs.get(key);
}

test("CLI adapters project exact Git and GitHub source truth", async () => {
  const evidenceProfile = {
    schema_version: 1,
    profile_id: "base-owned-evidence",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "exact-diff",
      kind: "tests",
      name: "Exact diff validation",
      executable: "git",
      args: ["diff", "--check", "{{base_commit}}...{{head_commit}}"],
      fidelity: "real-git",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  const commands = [];
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args) {
      commands.push([command, ...args]);
      if (command === "git" && args[0] === "show") {
        return JSON.stringify(evidenceProfile);
      }
      if (command === "git" && args[0] === "diff" && args[1] === "--check") {
        return "";
      }
      return commandStub(command, args);
    },
  });
  const landingUnit = {
    base_commit: baseCommit,
    base_ref: "origin/main",
    branch,
    owner_repo: "operator-orchestration-service",
    repo_root: "/workspace/repo",
  };

  const source = await adapters.sourceAdapter.inspect(landingUnit);
  const pullRequest = await adapters.sourceAdapter.pullRequest(landingUnit);
  const evidence = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:base-profile" }],
    landing_unit: landingUnit,
    source,
  });

  assert.deepEqual(source, {
    base_commit: baseCommit,
    branch,
    changed_files: ["src/a.js", "test/a.test.js"],
    head_commit: headCommit,
    state: "pushed",
    upstream_commit: headCommit,
  });
  assert.deepEqual(pullRequest, {
    base_ref: "main",
    head_commit: headCommit,
    merge_commit: null,
    state: "open",
    url: "https://github.com/example/repo/pull/1",
  });
  assert.equal(evidence.profile_revision, baseCommit);
  assert.equal(evidence.results[0].result, "pass");
  assert.equal(commands.some((entry) =>
    entry.join(" ") ===
      `git show ${baseCommit}:contracts/delivery-art-work-session/evidence-profile.json`),
  true);

  const acceptedHeadEvidence = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:head-profile" }],
    landing_unit: landingUnit,
    profile_revision: headCommit,
    source,
  });
  assert.equal(acceptedHeadEvidence.profile_revision, headCommit);
  assert.equal(commands.some((entry) =>
    entry.join(" ") ===
      `git show ${headCommit}:contracts/delivery-art-work-session/evidence-profile.json`),
  true);
});

test("CLI evidence acquisition records invalid candidate and accepted profiles as failed evidence", async () => {
  const validProfile = {
    schema_version: 1,
    profile_id: "base-owned-evidence",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "exact-diff",
      kind: "tests",
      name: "Exact diff validation",
      executable: "git",
      args: ["diff", "--check", "{{base_commit}}...{{head_commit}}"],
      fidelity: "real-git",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  const invalidProfile = structuredClone(validProfile);
  invalidProfile.commands[0].fidelity = "live-backend";
  invalidProfile.commands[0].kind = "runtime_and_live";
  invalidProfile.commands[0].timeout_seconds = 3600;
  const incompleteProfile = structuredClone(validProfile);
  incompleteProfile.commands[0].fidelity = "filesystem";
  let executedProfileCommand = false;
  let candidateProfile = invalidProfile;
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args) {
      if (command === "git" && args[0] === "show") {
        return JSON.stringify(
          String(args[1]).startsWith(headCommit)
            ? candidateProfile
            : validProfile,
        );
      }
      if (
        command === "git" &&
        args[0] === "diff" &&
        args[1] === "--check"
      ) executedProfileCommand = true;
      return commandStub(command, args);
    },
  });
  const landingUnit = {
    base_commit: baseCommit,
    base_ref: "origin/main",
    branch,
    owner_repo: "operator-orchestration-service",
    repo_root: "/workspace/repo",
  };
  const source = await adapters.sourceAdapter.inspect(landingUnit);
  const operatingCases = [{
    fidelity: "live-backend",
    id: "case:operating",
    target_readiness: "operating-ready",
  }];

  const candidateFailure = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{
      fidelity: "real-git",
      id: "case:merge-ready",
      target_readiness: "merge-ready",
    }],
    landing_unit: landingUnit,
    source,
  });
  assert.equal(candidateFailure.profile_revision, headCommit);
  assert.equal(candidateFailure.results[0].result, "fail");
  assert.equal(candidateFailure.results[0].kind, "validations");
  assert.match(candidateFailure.results[0].command, /delivery_art_evidence_profile_invalid/);
  assert.equal(executedProfileCommand, false);
  assert.equal(projectDeliveryArtOwnerEvidence(candidateFailure).acquisition.state, "blocked");

  candidateProfile = incompleteProfile;
  const incompleteCandidateFailure = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{
      fidelity: "real-git",
      id: "case:merge-ready",
      target_readiness: "merge-ready",
    }],
    landing_unit: landingUnit,
    source,
  });
  assert.equal(incompleteCandidateFailure.profile_revision, headCommit);
  assert.match(
    incompleteCandidateFailure.results[0].command,
    /delivery_art_evidence_profile_incomplete/,
  );
  assert.equal(executedProfileCommand, false);

  candidateProfile = invalidProfile;
  const acceptedFailure = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: operatingCases,
    landing_unit: landingUnit,
    profile_revision: headCommit,
    source,
  });
  assert.equal(acceptedFailure.profile_revision, headCommit);
  assert.equal(acceptedFailure.results[0].result, "fail");
  assert.equal(projectDeliveryArtOwnerEvidence(acceptedFailure).acquisition.state, "blocked");
  assert.equal(executedProfileCommand, false);
});

test("CLI evidence acquisition uses the nearest valid reviewed ancestor only for base repair", async () => {
  const ancestorCommit = "3".repeat(40);
  const validProfile = {
    schema_version: 1,
    profile_id: "reviewed-ancestor-evidence",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "exact-diff",
      kind: "tests",
      name: "Exact diff validation",
      executable: "git",
      args: ["diff", "--check", "{{base_commit}}...{{head_commit}}"],
      fidelity: "real-git",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  const invalidBaseProfile = structuredClone(validProfile);
  invalidBaseProfile.commands[0].timeout_seconds = 3600;
  const commands = [];
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args) {
      commands.push([command, ...args]);
      if (command === "git" && args[0] === "log") {
        return `${baseCommit}\n${ancestorCommit}\n`;
      }
      if (command === "git" && args[0] === "show") {
        const revision = String(args[1]).split(":", 1)[0];
        return JSON.stringify(
          revision === baseCommit ? invalidBaseProfile : validProfile,
        );
      }
      if (command === "git" && args[0] === "diff" && args[1] === "--check") {
        return "";
      }
      return commandStub(command, args);
    },
  });
  const landingUnit = {
    base_commit: baseCommit,
    base_ref: "origin/main",
    branch,
    owner_repo: "operator-orchestration-service",
    repo_root: "/workspace/repo",
  };
  const source = await adapters.sourceAdapter.inspect(landingUnit);
  const evidence = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:merge-ready" }],
    landing_unit: landingUnit,
    source,
  });
  assert.equal(evidence.profile_revision, ancestorCommit);
  assert.equal(evidence.results[0].result, "pass");
  assert.equal(commands.some((entry) =>
    entry.join(" ") ===
      `git show ${ancestorCommit}:contracts/delivery-art-work-session/evidence-profile.json`),
  true);

  const accepted = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:accepted" }],
    landing_unit: landingUnit,
    profile_revision: headCommit,
    source,
  });
  assert.equal(accepted.profile_revision, headCommit);
});

test("main-only bootstrap clones inspect the exact published origin branch without Git upstream mapping", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-main-only-publication-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git"), seed = path.join(root, "seed"), repo = path.join(root, "repo");
  const git = (cwd, ...args) => String(execFileSync("git", ["-c", "user.name=Synthetic source", "-c", "user.email=source@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).trim();
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(root, "init", "--initial-branch=main", seed);
  await writeFile(path.join(seed, "app.txt"), "base\n");
  git(seed, "add", "."); git(seed, "commit", "-m", "Synthetic base");
  git(seed, "remote", "add", "origin", remote); git(seed, "push", "origin", "main");
  git(root, "clone", "--single-branch", "--branch", "main", remote, repo);
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-c", branch);
  await writeFile(path.join(repo, "app.txt"), "authored source\n");
  git(repo, "add", "."); git(repo, "commit", "-m", "Synthetic authored source");
  const head = git(repo, "rev-parse", "HEAD");
  const { sourceAdapter } = createDeliveryArtLifecycleCliAdapters({ brokerRequest() { throw new Error("No broker effect expected"); } });
  const unit = { base_commit: base, base_ref: "origin/main", branch, repo_root: repo };
  assert.equal((await sourceAdapter.inspect(unit)).state, "unpushed");
  // Mirror the actual publisher's verified-head bookmark and branch metadata.
  git(repo, "push", remote, `${head}:refs/heads/${branch}`);
  git(repo, "update-ref", `refs/remotes/origin/${branch}`, head);
  git(repo, "config", `branch.${branch}.remote`, "origin");
  git(repo, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  assert.equal(git(repo, "config", "--get-all", "remote.origin.fetch"), "+refs/heads/main:refs/remotes/origin/main");
  assert.equal(git(repo, "for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`), "",
    "The branch has no upstream tracking ref under the main-only fetch mapping");
  assert.equal(git(repo, "ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0], head);
  assert.equal((await sourceAdapter.inspect(unit)).state, "pushed");
  assert.equal((await sourceAdapter.inspect(unit)).upstream_commit, head);
  git(repo, "update-ref", `refs/remotes/origin/${branch}`, base);
  assert.equal((await sourceAdapter.inspect(unit)).state, "unpushed", "A stale exact branch ref must still deny");
  git(repo, "update-ref", "-d", `refs/remotes/origin/${branch}`);
  git(repo, "update-ref", "refs/remotes/origin/another-branch", head);
  assert.equal((await sourceAdapter.inspect(unit)).state, "unpushed", "An unrelated matching head cannot substitute for this branch");
});

test("CLI source inspection uses the recorded base commit and proves real Git ancestry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-lifecycle-real-git-"));
  const remoteRoot = path.join(root, "remote.git");
  const repoRoot = path.join(root, "repo");
  const git = (cwd, args) => String(execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }) ?? "").trim();
  git(root, ["init", "--bare", "--initial-branch=main", remoteRoot]);
  git(root, ["clone", remoteRoot, repoRoot]);
  git(repoRoot, ["config", "user.email", "operator@example.test"]);
  git(repoRoot, ["config", "user.name", "Operator"]);
  await writeFile(path.join(repoRoot, "source.txt"), "base\n", "utf8");
  git(repoRoot, ["add", "source.txt"]);
  git(repoRoot, ["commit", "-m", "base"]);
  git(repoRoot, ["push", "--set-upstream", "origin", "main"]);
  const recordedBase = git(repoRoot, ["rev-parse", "HEAD"]);
  git(repoRoot, ["switch", "-c", branch]);
  await writeFile(path.join(repoRoot, "source.txt"), "base\nchange\n", "utf8");
  git(repoRoot, ["commit", "-am", "change"]);
  git(repoRoot, ["push", "--set-upstream", "origin", branch]);

  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
  });
  const landingUnit = {
    base_commit: recordedBase,
    base_ref: "origin/main",
    branch,
    repo_root: repoRoot,
  };
  const pushed = await adapters.sourceAdapter.inspect(landingUnit);
  assert.equal(pushed.base_commit, recordedBase);
  assert.equal(pushed.state, "pushed");
  assert.deepEqual(pushed.changed_files, ["source.txt"]);

  git(repoRoot, ["switch", "main"]);
  git(repoRoot, ["branch", "-D", branch]);
  git(repoRoot, ["switch", "--orphan", branch]);
  await writeFile(path.join(repoRoot, "diverged.txt"), "diverged\n", "utf8");
  git(repoRoot, ["add", "diverged.txt"]);
  git(repoRoot, ["commit", "-m", "diverged"]);
  git(repoRoot, ["push", "--force", "--set-upstream", "origin", branch]);

  const diverged = await adapters.sourceAdapter.inspect(landingUnit);
  assert.equal(diverged.state, "base-diverged");
});

test("CLI source adapter acquires typed evidence from a trusted profile for the exact pushed source", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oos-lifecycle-evidence-"));
  const remoteRoot = path.join(root, "remote.git");
  const repoRoot = path.join(root, "repo");
  const profilePath = path.join(root, "trusted-evidence-profile.json");
  const git = (cwd, args) => String(execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }) ?? "").trim();
  git(root, ["init", "--bare", "--initial-branch=main", remoteRoot]);
  git(root, ["clone", remoteRoot, repoRoot]);
  git(repoRoot, ["config", "user.email", "agent-gary@example.test"]);
  git(repoRoot, ["config", "user.name", "Agent Gary"]);
  await writeFile(path.join(repoRoot, "source.txt"), "base\n", "utf8");
  git(repoRoot, ["add", "source.txt"]);
  git(repoRoot, ["commit", "-m", "base"]);
  git(repoRoot, ["push", "--set-upstream", "origin", "main"]);
  const recordedBase = git(repoRoot, ["rev-parse", "HEAD"]);
  git(repoRoot, ["switch", "-c", branch]);
  await writeFile(path.join(repoRoot, "source.txt"), "base\nchange\n", "utf8");
  git(repoRoot, ["commit", "-am", "change"]);
  git(repoRoot, ["push", "--set-upstream", "origin", branch]);

  const profile = {
    schema_version: 1,
    profile_id: "trusted-test-profile",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "exact-source-proof",
      kind: "tests",
      name: "Exact source proof",
      executable: "git",
      args: ["diff", "--check", "{{base_commit}}...{{head_commit}}"],
      fidelity: "real-git",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  profile.commands.push(
    { ...profile.commands[0], id: "same-source-check", conformance_binding: "none" },
    { ...profile.commands[0], id: "separate-fidelity", fidelity: "sandbox-runtime", conformance_binding: "none" },
  );
  await writeFile(profilePath, `${JSON.stringify(profile)}\n`, "utf8");
  const timestamps = [
    new Date("2026-09-24T07:00:00.000Z"),
    new Date("2026-09-24T07:00:01.000Z"),
  ];
  let executions = 0;
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    clock: () => timestamps.shift() ?? new Date("2026-09-24T07:00:01.000Z"),
    evidenceProfilePath: profilePath,
    providerId: "delivery-source-executor",
    execFileSyncImpl(executable, args, options) {
      if (executable === "git" && args[0] === "diff" && args[1] === "--check") executions++;
      return execFileSync(executable, args, options);
    },
  });
  const landingUnit = {
    base_commit: recordedBase,
    base_ref: "origin/main",
    branch,
    owner_repo: "operator-orchestration-service",
    repo_root: repoRoot,
  };
  const source = await adapters.sourceAdapter.inspect(landingUnit);
  const receipt = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:exact-source" }],
    landing_unit: landingUnit,
    source,
  });

  assert.equal(receipt.provider.id, "delivery-source-executor");
  assert.equal(receipt.source_revision, source.head_commit);
  assert.equal(receipt.results[0].result, "pass");
  assert.deepEqual(receipt.results[0].conformance_case_ids, ["case:exact-source"]);
  assert.equal(executions, 2);
  assert.equal(receipt.results.length, 3);
  assert.deepEqual(receipt.results[1].conformance_case_ids, []);
  assert.notEqual(receipt.results[0].result_digest, receipt.results[1].result_digest);
  assert.match(receipt.evidence_digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(receipt.receipt_digest, /^sha256:[0-9a-f]{64}$/);

  profile.commands[0] = {
    ...profile.commands[0],
    args: ["-e", "process.exit(2)"],
    executable: "node",
  };
  await writeFile(profilePath, `${JSON.stringify(profile)}\n`, "utf8");
  const failedAdapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    evidenceProfilePath: profilePath,
  });
  const failed = await failedAdapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "real-git", id: "case:exact-source" }],
    landing_unit: landingUnit,
    source,
  });
  assert.equal(failed.results[0].result, "fail");

  profile.commands[0] = {
    ...profile.commands[0],
    args: ["-e", "require('node:fs').writeFileSync('unexpected.txt', 'changed')"],
  };
  await writeFile(profilePath, `${JSON.stringify(profile)}\n`, "utf8");
  const mutationAdapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    evidenceProfilePath: profilePath,
  });
  await assert.rejects(
    mutationAdapters.sourceAdapter.acquireEvidence({
      conformance_cases: [{ fidelity: "real-git", id: "case:exact-source" }],
      landing_unit: landingUnit,
      source,
    }),
    { code: "delivery_art_owner_evidence_source_mutated" },
  );
});

test("runtime evidence receives explicit verification-only context without enabling mutation", async () => {
  const evidenceProfile = {
    schema_version: 1,
    profile_id: "runtime-evidence-context",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "runtime-readback",
      kind: "runtime_and_live",
      name: "Runtime readback",
      executable: "node",
      args: ["-e", "process.exit(0)"],
      fidelity: "live-backend",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  let observedEnvironment = null;
  let observedDetached = null;
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args, options) {
      if (command === "git" && args[0] === "show") {
        return JSON.stringify(evidenceProfile);
      }
      if (command === "node") {
        observedEnvironment = options.env;
        observedDetached = options.detached;
        return "";
      }
      return commandStub(command, args);
    },
  });
  const landingUnit = {
    base_commit: baseCommit,
    base_ref: "origin/main",
    branch,
    owner_repo: "operator-orchestration-service",
    repo_root: "/workspace/repo",
  };
  const source = await adapters.sourceAdapter.inspect(landingUnit);
  const receipt = await adapters.sourceAdapter.acquireEvidence({
    conformance_cases: [{ fidelity: "live-backend", id: "case:runtime" }],
    landing_unit: landingUnit,
    required_evidence_kinds: ["runtime_and_live"],
    source,
  });

  assert.equal(receipt.results[0].result, "pass");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_EVIDENCE_EXECUTION, "true");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_EVIDENCE_MODE, "verification-only");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_EVIDENCE_COMMAND_ID, "runtime-readback");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_MUTATION_ENABLED, "false");
  assert.equal(observedDetached, true);
});

test("test evidence receives a minimal environment without caller composition or secret state", async () => {
  const evidenceProfile = {
    schema_version: 1,
    profile_id: "test-evidence-context",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "unit-test",
      kind: "tests",
      name: "Unit test",
      executable: "node",
      args: ["-e", "process.exit(0)"],
      fidelity: "pure-unit",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  let observedEnvironment = null;
  let observedDetached = null;
  const inherited = {
    CGG_REFINEMENT_CALLER_SECRET: "must-not-reach-owner-tests",
    DEVINT_NAMESPACE: "devint-unrelated-runtime",
    DEVINT_PROFILE_JSON: '{"lifecycle":"active"}',
    OOS_DELIVERY_ART_EVIDENCE_ACQUISITION_ID: "stale-acquisition",
    OOS_DELIVERY_ART_EVIDENCE_COMMAND_ID: "stale-command",
    OOS_DELIVERY_ART_EVIDENCE_EXECUTION: "true",
    OOS_DELIVERY_ART_EVIDENCE_MODE: "verification-only",
    OOS_DELIVERY_ART_MUTATION_ENABLED: "true",
  };
  Object.assign(process.env, inherited);
  try {
    const adapters = createDeliveryArtLifecycleCliAdapters({
      async brokerRequest() {
        throw new Error("broker request was not expected");
      },
      execFileSyncImpl(command, args, options) {
        if (command === "git" && args[0] === "show") {
          return JSON.stringify(evidenceProfile);
        }
        if (command === "node") {
          observedEnvironment = options.env;
          observedDetached = options.detached;
          return "";
        }
        return commandStub(command, args);
      },
    });
    const landingUnit = {
      base_commit: baseCommit,
      base_ref: "origin/main",
      branch,
      owner_repo: "operator-orchestration-service",
      repo_root: "/workspace/repo",
    };
    const source = await adapters.sourceAdapter.inspect(landingUnit);
    await adapters.sourceAdapter.acquireEvidence({
      conformance_cases: [{ fidelity: "pure-unit", id: "case:test" }],
      landing_unit: landingUnit,
      required_evidence_kinds: ["tests"],
      source,
    });
  } finally {
    for (const name of Object.keys(inherited)) delete process.env[name];
  }

  for (const name of Object.keys(inherited)) {
    assert.equal(observedEnvironment[name], undefined);
  }
  assert.equal(observedEnvironment.CI, "true");
  assert.equal(observedEnvironment.NO_COLOR, "1");
  assert.equal(observedEnvironment.PATH, process.env.PATH);
  assert.equal(observedDetached, false);
});

test("runtime evidence retains composition context only behind its purpose-bound marker", async () => {
  const evidenceProfile = {
    schema_version: 1,
    profile_id: "runtime-evidence-context",
    owner_repo: "operator-orchestration-service",
    commands: [{
      id: "runtime-readback",
      kind: "runtime_and_live",
      name: "Runtime readback",
      executable: "node",
      args: ["-e", "process.exit(0)"],
      fidelity: "live-backend",
      conformance_binding: "matching-fidelity",
      timeout_seconds: 30,
    }],
  };
  let observedEnvironment = null;
  process.env.DEVINT_NAMESPACE = "devint-runtime-proof";
  try {
    const adapters = createDeliveryArtLifecycleCliAdapters({
      async brokerRequest() {
        throw new Error("broker request was not expected");
      },
      execFileSyncImpl(command, args, options) {
        if (command === "git" && args[0] === "show") {
          return JSON.stringify(evidenceProfile);
        }
        if (command === "node") {
          observedEnvironment = options.env;
          return "";
        }
        return commandStub(command, args);
      },
    });
    const landingUnit = {
      base_commit: baseCommit,
      base_ref: "origin/main",
      branch,
      owner_repo: "operator-orchestration-service",
      repo_root: "/workspace/repo",
    };
    const source = await adapters.sourceAdapter.inspect(landingUnit);
    await adapters.sourceAdapter.acquireEvidence({
      conformance_cases: [{ fidelity: "live-backend", id: "case:runtime" }],
      landing_unit: landingUnit,
      required_evidence_kinds: ["runtime_and_live"],
      source,
    });
  } finally {
    delete process.env.DEVINT_NAMESPACE;
  }

  assert.equal(observedEnvironment.DEVINT_NAMESPACE, "devint-runtime-proof");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_EVIDENCE_EXECUTION, "true");
  assert.equal(observedEnvironment.OOS_DELIVERY_ART_EVIDENCE_MODE, "verification-only");
});

test("CLI pull-request inspection rejects the wrong base branch", async () => {
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args) {
      if (command === "gh") {
        return JSON.stringify([{
          baseRefName: "release",
          headRefOid: headCommit,
          isDraft: false,
          mergeCommit: null,
          state: "OPEN",
          url: "https://github.com/example/repo/pull/1",
        }]);
      }
      return commandStub(command, args);
    },
  });

  const pullRequest = await adapters.sourceAdapter.pullRequest({
    base_ref: "origin/main",
    branch,
    repo_root: "/workspace/repo",
  });

  assert.equal(pullRequest.base_ref, "release");
  assert.equal(pullRequest.state, "wrong-base");
});

test("CLI pull-request inspection resolves the packet-bound URL exactly", async () => {
  const prUrl = "https://github.com/example/repo/pull/41";
  const commands = [];
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest() {
      throw new Error("broker request was not expected");
    },
    execFileSyncImpl(command, args) {
      commands.push([command, ...args]);
      return JSON.stringify({
        baseRefName: "main",
        headRefOid: headCommit,
        isDraft: false,
        mergeCommit: { oid: "3".repeat(40) },
        state: "MERGED",
        url: prUrl,
      });
    },
  });

  const pullRequest = await adapters.sourceAdapter.pullRequest(
    {
      base_ref: "origin/main",
      branch,
      repo_root: "/workspace/repo",
    },
    { head_commit: headCommit, url: prUrl },
  );

  assert.deepEqual(commands, [[
    "gh",
    "pr",
    "view",
    prUrl,
    "--json",
    "state,isDraft,url,headRefOid,baseRefName,mergeCommit",
  ]]);
  assert.equal(pullRequest.state, "merged");
  assert.equal(pullRequest.url, prUrl);
});

test("lifecycle reconciliation resumes after a real process crash without duplicating durable state", async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), "oos-lifecycle-crash-"));
  const plan = {
    schema_version: 1,
    artifact_type: "delivery_art_lifecycle_plan",
    lifecycle_id: "lifecycle:delivery-698-work-item-819-crash-proof",
    created_at: "2026-08-12T17:00:00+08:00",
    delivery_id: "delivery-698",
    covered_work_item_ids: ["work-item-819"],
    operator: { id: "operator:workspace-owner", decision_source: "operator" },
    landing_unit: {
      decision: "child_isolated_landing_unit",
      split_reason: "One owner-repo source and rollback boundary.",
      repo_root: stateRoot,
      owner_repo: "operator-orchestration-service",
      base_ref: "origin/main",
      branch,
      rollback_boundary: "Revert the OOS pull request.",
    },
    architecture: { required: false, packet_path: null },
    artifacts: {
      work_start_path: ".art/work-start.json",
      review_packet_path: ".art/review-packet.json",
      readiness_receipt_path: ".art/readiness.json",
      evidence_path: ".art/evidence.json",
    },
  };
  await writeFile(
    path.join(stateRoot, "plan.json"),
    `${JSON.stringify(plan, null, 2)}\n`,
    "utf8",
  );
  const worker = fileURLToPath(new URL(
    "../test-fixtures/delivery-art-lifecycle-crash-worker.mjs",
    import.meta.url,
  ));

  const interrupted = spawnSync(process.execPath, [worker, stateRoot, "crash"], {
    encoding: "utf8",
  });
  assert.equal(interrupted.status, 23);

  const resumed = spawnSync(process.execPath, [worker, stateRoot, "recover"], {
    encoding: "utf8",
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  const result = JSON.parse(resumed.stdout);
  assert.deepEqual(result.executed_actions, ["evaluate-work-start"]);
  assert.equal(result.projection.gate, "source-work");

  const attempts = JSON.parse(
    await readFile(path.join(stateRoot, "evaluation-attempts.json"), "utf8"),
  );
  assert.equal(attempts.length, 2);
  assert.equal(new Set(attempts).size, 1);
  const durable = JSON.parse(
    await readFile(path.join(stateRoot, "durable-work-start.json"), "utf8"),
  );
  const local = JSON.parse(
    await readFile(path.join(stateRoot, ".art/work-start.json"), "utf8"),
  );
  assert.equal(local.integrity.content_digest, durable.integrity.content_digest);
  assert.equal(local.custody.uri, durable.custody.uri);
});

test("CLI ART adapter reads canonical target statuses through the broker", async () => {
  const requests = [];
  const adapters = createDeliveryArtLifecycleCliAdapters({
    async brokerRequest(request) {
      requests.push(request);
      return {
        body: {
          status: request.path.includes("819") ? "done" : "retired",
        },
        ok: true,
      };
    },
  });

  const statuses = await adapters.artAdapter.statuses([
    "work-item-819",
    "work-item-820",
  ]);

  assert.deepEqual(statuses, ["done", "retired"]);
  assert.deepEqual(
    requests.map((request) => `${request.method} ${request.path}`),
    [
      "GET /v1/delivery-work-items/work-item-819/status",
      "GET /v1/delivery-work-items/work-item-820/status",
    ],
  );
});

test("art lifecycle status exposes the resumable state without mutating the broker", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "oos-lifecycle-cli-"));
  const planPath = path.join(repoRoot, "plan.json");
  await writeFile(planPath, JSON.stringify({
    schema_version: 1,
    artifact_type: "delivery_art_lifecycle_plan",
    lifecycle_id: "lifecycle:delivery-698-work-item-819",
    created_at: "2026-08-12T17:00:00+08:00",
    delivery_id: "delivery-698",
    covered_work_item_ids: ["work-item-819"],
    operator: { id: "operator:workspace-owner", decision_source: "operator" },
    landing_unit: {
      decision: "child_isolated_landing_unit",
      split_reason: "One owner-repo source and rollback boundary.",
      repo_root: repoRoot,
      owner_repo: "operator-orchestration-service",
      base_ref: "origin/main",
      branch,
      rollback_boundary: "Revert the OOS pull request.",
    },
    architecture: { required: false, packet_path: null },
    artifacts: {
      work_start_path: ".art/work-start.json",
      review_packet_path: ".art/review-packet.json",
      readiness_receipt_path: ".art/readiness.json",
      evidence_path: ".art/evidence.json",
    },
  }), "utf8");
  const output = [];

  const exitCode = await runArtCliCommand({
    argv: ["lifecycle", "status", planPath],
    execFileSyncImpl: commandStub,
    spawnImpl() {
      throw new Error("status must not mutate or read the broker before finalization");
    },
    stdout: { write(chunk) { output.push(String(chunk)); } },
  });

  const result = JSON.parse(output.join(""));
  assert.equal(exitCode, 0);
  assert.equal(result.lifecycle_id, "lifecycle:delivery-698-work-item-819");
  assert.equal(result.projection.next_action, "draft-work-start");
  assert.deepEqual(result.executed_actions, []);
});
