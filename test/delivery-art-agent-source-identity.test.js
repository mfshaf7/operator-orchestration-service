import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { instanceSourceProof } from "../test-fixtures/instance-source-authority.js";
import { instanceSourceReference } from "../src/instance-records/source-proof.js";

import {
  AgentSourceIdentityError,
  createAgentSourceIdentityAdapter,
} from "../src/delivery-art/agent-source-identity.js";

const CONTRACT = JSON.parse(readFileSync(
  new URL(
    "../contracts/delivery-art-work-session/agent-source-identity.json",
    import.meta.url,
  ),
  "utf8",
));
const NOW = new Date("2026-09-12T12:00:00Z");
const TOKEN = "test-installation-token-that-must-never-escape";

function git(cwd, ...args) {
  return String(execFileSync("git", args, { cwd, encoding: "utf8" }) ?? "").trim();
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "oos-agent-source-"));
  const repoRoot = path.join(root, "operator-orchestration-service");
  const credentialRoot = path.join(root, "runtime");
  mkdirSync(repoRoot);
  mkdirSync(credentialRoot, { mode: 0o700 });
  chmodSync(credentialRoot, 0o700);
  writeFileSync(path.join(credentialRoot, "projection.lock"), "", { mode: 0o600 });
  chmodSync(path.join(credentialRoot, "projection.lock"), 0o600);
  git(repoRoot, "init", "-b", "main");
  git(repoRoot, "config", "user.name", "Bootstrap Human");
  git(repoRoot, "config", "user.email", "human@example.test");
  writeFileSync(path.join(repoRoot, "source.txt"), "base\n");
  git(repoRoot, "add", "source.txt");
  git(repoRoot, "commit", "-m", "Base");
  const base = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "switch", "-c", "feature/1137-agent-gary-oos-activation");
  const session = {
    landing_unit_id: "delivery-892-agent-gary-oos-activation",
    owner_repo: "operator-orchestration-service",
    covered_work_item_ids: ["work-item-1137"],
    landing_unit: {
      base_commit: base,
      base_ref: "origin/main",
      branch: "feature/1137-agent-gary-oos-activation",
    },
  };
  const sessionDigest = createHash("sha256")
    .update(session.landing_unit_id)
    .digest("hex")
    .slice(0, 24);
  const sessionRoot = path.join(credentialRoot, "sessions", sessionDigest);
  mkdirSync(sessionRoot, { recursive: true, mode: 0o700 });
  chmodSync(sessionRoot, 0o700);
  const credentialPath = path.join(sessionRoot, "credential.json");
  const credential = {
    schema_version: 1,
    identity_id: CONTRACT.identity.identity_id,
    logical_agent_id: CONTRACT.identity.logical_agent_id,
    provider_principal: CONTRACT.identity.provider_principal,
    app_id: CONTRACT.identity.app_id,
    installation_id: CONTRACT.identity.installation_id,
    repository: "mfshaf7/operator-orchestration-service",
    repository_id: 1213863054,
    landing_unit_id: session.landing_unit_id,
    branch: session.landing_unit.branch,
    fetched_base: session.landing_unit.base_commit,
    human_reviewer_id: CONTRACT.identity.human_reviewer_id,
    token: TOKEN,
    token_expires_at: "2026-09-12T13:00:00Z",
  };
  function writeCredential(value = credential) {
    writeFileSync(credentialPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    chmodSync(credentialPath, 0o600);
  }
  writeCredential();
  return {
    cleanup: () => rmSync(root, { force: true, recursive: true }),
    credential,
    credentialPath,
    credentialRoot,
    repoRoot,
    session,
    writeCredential,
  };
}

function response(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return structuredClone(value); },
  };
}

function provider({
  broadScope = false,
  canonicalBranch = null,
  existingPullRequestHead = null,
  historicalPullRequestHead = null,
  principal = CONTRACT.identity.provider_principal,
  repositoryFullName = "mfshaf7/operator-orchestration-service",
  repositoryId = 1213863054,
} = {}) {
  const calls = [];
  let head = null;
  const pullRequest = (pullRequestHead) => ({
    number: 42,
    state: "open",
    draft: false,
    html_url: `https://github.com/${repositoryFullName}/pull/42`,
    user: { login: principal },
    base: { ref: "main" },
    head: { sha: pullRequestHead },
    requested_reviewers: [],
  });
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({
      body: options.body ? JSON.parse(options.body) : null,
      method: options.method ?? "GET",
      path: `${parsed.pathname}${parsed.search}`,
    });
    assert.equal(options.headers.authorization, `Bearer ${TOKEN}`);
    if (parsed.pathname === "/installation/repositories") {
      const repositories = [{
        id: repositoryId,
        full_name: repositoryFullName,
      }];
      if (broadScope) repositories.push({ id: 1, full_name: "mfshaf7/other" });
      return response({ total_count: repositories.length, repositories });
    }
    if (parsed.pathname === `/repos/${repositoryFullName}/branches/main`) {
      return response(canonicalBranch);
    }
    if (parsed.pathname.includes("/git/ref/heads/")) {
      return response({ object: { sha: head } });
    }
    if (parsed.pathname.endsWith("/pulls") && options.method === "POST") {
      const body = JSON.parse(options.body);
      return response({ ...pullRequest(head), base: { ref: body.base } }, 201);
    }
    if (parsed.pathname.endsWith("/requested_reviewers")) return response({}, 201);
    if (parsed.pathname.endsWith("/pulls/42")) return response(pullRequest(head));
    if (parsed.pathname.endsWith("/pulls") || parsed.pathname.includes("/pulls?")) {
      return response([
        ...(existingPullRequestHead === null ? [] : [pullRequest(existingPullRequestHead)]),
        ...(historicalPullRequestHead === null ? [] : [{
          ...pullRequest(historicalPullRequestHead), number: 41, state: "closed", merged_at: NOW.toISOString(),
        }]),
      ]);
    }
    throw new Error(`unexpected provider call: ${parsed.pathname}${parsed.search}`);
  };
  return {
    calls,
    fetchImpl,
    setHead(value) { head = value; },
  };
}

function testAdapter(fixture, providerFixture, overrides = {}) {
  const execFileSyncImpl = (executable, args, options) => {
    if (executable === "git" && args[0] === "push") {
      return overrides.onPush?.({ args, options }) ?? "ok";
    }
    return execFileSync(executable, args, options);
  };
  return createAgentSourceIdentityAdapter({
    clock: () => NOW,
    credentialRoot: fixture.credentialRoot,
    enabled: true,
    execFileSyncImpl,
    fetchImpl: providerFixture.fetchImpl,
    lock: async (_path, operation) => operation(),
    ...overrides,
  });
}

test("Agent source preflight proves identity and provider without exposing credentials", async (t) => {
  const fixture = setup();
  t.after(fixture.cleanup);
  const providerFixture = provider();
  const adapter = testAdapter(fixture, providerFixture);

  const projection = await adapter.preflight({ session: fixture.session });

  assert.equal(projection.identity.state, "ready");
  assert.equal(projection.provider.state, "ready");
  assert.equal(projection.runtime.profile_id, "accepted-idea-delivery");
  assert.equal(projection.runtime.secret_values_embedded, false);
  assert.match(projection.runtime.credential_ref, /^env:\/\//);
  assert.equal(JSON.stringify(projection).includes(TOKEN), false);
});

test("workflow credentials require explicit maintenance purpose and exact approval, never ordinary runtime adoption", async t => {
  const fixture = setup(); t.after(fixture.cleanup);
  const providerFixture = provider();
  const purpose = { purpose: "workflow-maintenance", approval_ref: "operator:2026-10-19-gary-workflows" };
  fixture.writeCredential({ ...fixture.credential, ...purpose });
  const ordinary = testAdapter(fixture, providerFixture);
  assert.equal((await ordinary.preflight({ session: fixture.session })).identity.state, "invalid");
  assert.equal(providerFixture.calls.length, 0);
  const authorized = testAdapter(fixture, providerFixture, { credentialPurpose: purpose });
  assert.equal((await authorized.preflight({ session: fixture.session })).identity.state, "ready");
  const wrong = testAdapter(fixture, providerFixture, { credentialPurpose: { ...purpose, approval_ref: "operator:other" } });
  assert.equal((await wrong.preflight({ session: fixture.session })).identity.state, "invalid");
  fixture.writeCredential();
  assert.equal((await authorized.preflight({ session: fixture.session })).identity.state, "invalid");
});

test("source-intent metadata uses the admitted owner policy without reading tokens or changing real Git authorship", t => {
  const fixture = setup(); t.after(fixture.cleanup);
  const providerFixture = provider(); const adapter = testAdapter(fixture, providerFixture);
  rmSync(fixture.credentialPath);
  const before = git(fixture.repoRoot, "config", "user.name");
  const binding = adapter.sourceIntentBinding({ session: fixture.session });
  assert.equal(binding.repository_id, fixture.credential.repository_id);
  assert.equal(binding.rotate_before_expiry_seconds, CONTRACT.runtime.rotate_before_expiry_seconds);
  assert.equal(binding.authorization_expires_at, null);
  assert.equal(git(fixture.repoRoot, "config", "user.name"), before);
  assert.equal(providerFixture.calls.length, 0);
  assert.equal(JSON.stringify(binding).includes(TOKEN), false);
  assert.throws(() => adapter.sourceIntentBinding({ session: { ...fixture.session, owner_repo: "unadmitted-client" } }), { code: "agent_source_repository_not_admitted" });
});

test("Agent source admits exactly the active Platform-selected owner repositories", async () => {
  assert.deepEqual(
    CONTRACT.repositories.map((entry) => entry.full_name),
    [
      "mfshaf7/workspace-governance",
      "mfshaf7/workspace-governance-control-fabric",
      "mfshaf7/context-governance-gateway",
      "mfshaf7/workspace-prototype-studio",
      "mfshaf7/governance-operations-console",
      "mfshaf7/platform-engineering",
      "mfshaf7/security-architecture",
      "mfshaf7/openclaw-runtime-distribution",
      "mfshaf7/openclaw-host-bridge",
      "mfshaf7/openclaw-telegram-enhanced",
      "mfshaf7/operator-orchestration-service",
    ],
  );
  assert.equal(
    CONTRACT.authority.platform_definition.digest,
    "sha256:5d5012280d8abb5494b5604d6540e195027562966fe0ec204d593925d34b0a85",
  );
  const fixture = setup();
  const adapter = testAdapter(fixture, provider());
  try {
    for (const [owner, id] of [
      ["workspace-governance-control-fabric", 1225028095],
      ["context-governance-gateway", 1229561793],
      ["governance-operations-console", 1317781281],
      ["openclaw-runtime-distribution", 1211058298],
    ]) {
      const prepared = await adapter.prepare({
        repoRoot: fixture.repoRoot,
        session: { ...fixture.session, owner_repo: owner },
      });
      assert.equal(prepared.repository, `mfshaf7/${owner}`);
      assert.equal(prepared.repository_id, id);
      assert.equal(prepared.secret_values_embedded, false);
    }
    await assert.rejects(
      adapter.prepare({
        repoRoot: fixture.repoRoot,
        session: { ...fixture.session, owner_repo: "unapproved" },
      }),
      { code: "agent_source_repository_not_admitted" },
    );
  } finally {
    fixture.cleanup();
  }
});

test("canonical new-owner binding selects the organization installation for actual Git publication without enlarging static recovery scope", async t => {
  const fixture = setup(); t.after(fixture.cleanup);
  fixture.session.owner_repo = "synthetic-owner";
  const repository = { full_name: "mfshaf7-workspace/synthetic-owner", id: 123456789 };
  fixture.writeCredential({ ...fixture.credential, repository: repository.full_name,
    repository_id: repository.id, installation_id: 172173010 });
  const providerFixture = provider({ repositoryFullName: repository.full_name, repositoryId: repository.id });
  let pushed = false;
  const reader = ({ ownerRepo, legacyRepository }) => {
    assert.equal(ownerRepo, "synthetic-owner"); assert.equal(legacyRepository, null);
    return { owner_repo: ownerRepo, repository, inventory_revision: "b".repeat(40), inventory_digest: "sha256:" + "c".repeat(64) };
  };
  const adapter = testAdapter(fixture, providerFixture, { repositoryReader: reader, onPush({ args }) {
    pushed = true; assert.equal(args[2], `https://github.com/${repository.full_name}.git`);
  } });
  const binding = adapter.sourceIntentBinding({ session: fixture.session });
  assert.equal(binding.installation_id, 172173010);
  assert.equal(binding.repository_id, repository.id);
  assert.equal((await adapter.inspectRepositoryAdmission({ session: fixture.session })).state, "ready");
  assert.equal((await adapter.preflight({ session: fixture.session })).provider.state, "ready");
  await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
  writeFileSync(path.join(fixture.repoRoot, "source.txt"), "Synthetic reviewed source\n");
  git(fixture.repoRoot, "add", "source.txt");
  git(fixture.repoRoot, "commit", "-m", "Synthetic organization source");
  providerFixture.setHead(git(fixture.repoRoot, "rev-parse", "HEAD"));
  const result = await adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session });
  assert.equal(result.state, "published"); assert.equal(result.installation_id, 172173010);
  assert.equal(pushed, true); assert.equal(JSON.stringify(result).includes(TOKEN), false);
  const ordinaryRecovery = testAdapter(fixture, providerFixture);
  assert.throws(() => ordinaryRecovery.sourceIntentBinding({ session: fixture.session }), { code: "agent_source_repository_not_admitted" });
});

test("canonical source authority loss before remote push denies publication instead of using retained credentials", async t => {
  const fixture = setup(); t.after(fixture.cleanup);
  let current = true;
  let pushes = 0;
  const providerFixture = provider();
  const actualFetch = providerFixture.fetchImpl;
  providerFixture.fetchImpl = async (...args) => {
    const result = await actualFetch(...args);
    current = false;
    return result;
  };
  const adapter = testAdapter(fixture, providerFixture, { onPush: () => { pushes += 1; },
    repositoryReader({ ownerRepo, legacyRepository }) {
      if (!current) throw new Error("synthetic private dependency failure must not leak");
      return { owner_repo: ownerRepo, repository: legacyRepository, inventory_revision: "b".repeat(40), inventory_digest: "sha256:" + "c".repeat(64) };
    } });
  await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
  writeFileSync(path.join(fixture.repoRoot, "source.txt"), "Synthetic reviewed source\n");
  git(fixture.repoRoot, "add", "source.txt");
  git(fixture.repoRoot, "commit", "-m", "Synthetic source awaiting authority");
  providerFixture.setHead(git(fixture.repoRoot, "rev-parse", "HEAD"));
  await assert.rejects(adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session }),
    error => error.code === "agent_source_repository_authority_unavailable" && !error.message.includes("private dependency"));
  assert.equal(pushes, 0);
});

test("Agent source repository admission fails closed on every projection mismatch", async (t) => {
  const fixture = setup();
  t.after(fixture.cleanup);
  const root = mkdtempSync(path.join(tmpdir(), "oos-agent-source-projection-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  async function inspect(name, mutate, ownerRepo = fixture.session.owner_repo) {
    const contractPath = path.join(root, `${name}.json`);
    if (mutate !== null) {
      const contract = structuredClone(CONTRACT);
      mutate(contract);
      writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`);
    }
    const adapter = createAgentSourceIdentityAdapter({
      contractPath,
      enabled: false,
    });
    return adapter.inspectRepositoryAdmission({
      session: { ...fixture.session, owner_repo: ownerRepo },
    });
  }

  const admitted = await inspect("admitted", () => {});
  const replay = await inspect("admitted-replay", () => {});
  assert.equal(admitted.state, "ready");
  assert.deepEqual(replay, admitted);

  const unadmitted = await inspect("unadmitted", () => {}, "retired-owner");
  assert.equal(unadmitted.reason_code, "agent_source_repository_not_admitted");

  const stale = await inspect("stale", (contract) => {
    contract.authority.platform_definition.revision = "0".repeat(40);
  });
  assert.equal(stale.reason_code, "agent_source_repository_projection_stale");

  const retired = await inspect("retired", (contract) => {
    contract.authority.repository_inventory.lifecycle = "retired";
  });
  assert.equal(retired.reason_code, "agent_source_repository_projection_retired");

  const omitted = await inspect("omitted", (contract) => {
    contract.repositories = contract.repositories.slice(0, -1);
  });
  assert.equal(omitted.reason_code, "agent_source_repository_projection_mismatch");

  const extra = await inspect("extra", (contract) => {
    contract.repositories.push({ full_name: "mfshaf7/unclassified", id: 1 });
  });
  assert.equal(extra.reason_code, "agent_source_repository_projection_mismatch");

  const unavailable = await inspect("unavailable", null);
  assert.equal(
    unavailable.reason_code,
    "agent_source_repository_projection_unavailable",
  );
  assert.equal(JSON.stringify([
    admitted,
    unadmitted,
    stale,
    retired,
    omitted,
    extra,
    unavailable,
  ]).includes(TOKEN), false);
});

for (const credentialPurpose of [null, { purpose: "workflow-maintenance", approval_ref: "operator:2026-10-19-gary-workflows" }]) {
test(`Agent source prepares exact authorship and publishes one exact head for human review (${credentialPurpose?.purpose ?? "ordinary-source"})`, async () => {
  const fixture = setup();
  const providerFixture = provider();
  let pushEnvironment = null;
  try {
    if (credentialPurpose) fixture.writeCredential({ ...fixture.credential, ...credentialPurpose });
    fixture.session.session_id = "work-session:delivery-892:" + fixture.session.landing_unit_id;
    const adapter = testAdapter(fixture, providerFixture, {
      credentialPurpose,
      onPush: ({ args, options }) => {
        pushEnvironment = options.env;
        assert.equal(args[1], "--porcelain");
        const flag = credentialPurpose ? "=" : "*";
        return `To upstream\n${flag}\t${args[3]}\t[branch]\nDone\n`;
      },
    });
    const before = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(before.state, "author-setup-required");
    assert.equal(JSON.stringify(before).includes(TOKEN), false);

    const prepared = await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(prepared.state, "author-ready");
    assert.equal(git(fixture.repoRoot, "config", "--local", "user.name"), "Agent Gary");
    assert.equal(
      git(fixture.repoRoot, "config", "--local", "user.email"),
      CONTRACT.identity.git_author_email,
    );

    writeFileSync(path.join(fixture.repoRoot, "source.txt"), "implemented\n");
    git(fixture.repoRoot, "add", "source.txt");
    git(fixture.repoRoot, "commit", "-m", "Activate Agent Gary source publishing");
    const head = git(fixture.repoRoot, "rev-parse", "HEAD");
    providerFixture.setHead(head);

    const result = await adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(result.state, "published");
    if (credentialPurpose) assert.equal(result.purpose, credentialPurpose.purpose);
    assert.equal(result.pushed_head, head);
    assert.equal(result.remote_branch_created, !credentialPurpose);
    assert.equal(result.session_id, fixture.session.session_id);
    assert.equal(result.owner_repo, fixture.session.owner_repo);
    assert.equal(result.pull_request.author, "mfshaf7-agent-gary[bot]");
    assert.equal(result.human_reviewer_id, "mfshaf7");
    assert.equal(result.secret_values_embedded, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.equal(providerFixture.calls.at(-1).body.reviewers[0], "mfshaf7");
    assert.equal(pushEnvironment.GIT_CONFIG_COUNT, "1");
    assert.equal(pushEnvironment.GIT_CONFIG_KEY_0, "credential.helper");
    assert.equal(pushEnvironment.GIT_CONFIG_VALUE_0, "");
    assert.match(pushEnvironment.GIT_ASKPASS, /agent_source_git_askpass\.mjs$/);
  } finally {
    fixture.cleanup();
  }
});
}

test("Agent source reconciles an existing pull request after its head advances", async () => {
  const fixture = setup();
  const providerFixture = provider({ existingPullRequestHead: fixture.session.landing_unit.base_commit });
  try {
    const adapter = testAdapter(fixture, providerFixture, {
      wait: async () => {},
    });
    await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
    writeFileSync(path.join(fixture.repoRoot, "source.txt"), "follow-up\n");
    git(fixture.repoRoot, "add", "source.txt");
    git(fixture.repoRoot, "commit", "-m", "Publish follow-up source");
    const head = git(fixture.repoRoot, "rev-parse", "HEAD");
    providerFixture.setHead(head);

    const result = await adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session });

    assert.equal(result.state, "published");
    assert.equal(result.pull_request.head_commit, head);
    assert.equal(
      providerFixture.calls.some((call) => call.path.endsWith("/pulls/42")),
      true,
    );
    assert.equal(
      providerFixture.calls.some(
        (call) => call.path.endsWith("/pulls") && call.method === "POST",
      ),
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("Agent source opens a fresh review when a historical merged PR used the branch name", async () => {
  const fixture = setup();
  const providerFixture = provider({ historicalPullRequestHead: fixture.session.landing_unit.base_commit });
  try {
    const adapter = testAdapter(fixture, providerFixture);
    await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
    writeFileSync(path.join(fixture.repoRoot, "source.txt"), "new landing unit\n");
    git(fixture.repoRoot, "add", "source.txt");
    git(fixture.repoRoot, "commit", "-m", "Publish new Landing Unit");
    const head = git(fixture.repoRoot, "rev-parse", "HEAD");
    providerFixture.setHead(head);
    const result = await adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(result.pull_request.head_commit, head);
    assert.equal(result.pull_request.state, "open");
    assert.equal(providerFixture.calls.some((call) =>
      call.path.endsWith("/pulls") && call.method === "POST"), true);
  } finally {
    fixture.cleanup();
  }
});

test("Agent source re-reads rotation and revocation state without persisting token values", async () => {
  const fixture = setup();
  const providerFixture = provider();
  try {
    const adapter = testAdapter(fixture, providerFixture);
    const first = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(first.authorization_expires_at, "2026-09-12T13:00:00Z");
    assert.equal(Object.hasOwn(first, "token_expires_at"), false);
    fixture.writeCredential({
      ...fixture.credential,
      token_expires_at: "2026-09-12T14:00:00Z",
    });
    const rotated = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(rotated.authorization_expires_at, "2026-09-12T14:00:00Z");
    rmSync(fixture.credentialPath);
    const revoked = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(revoked.state, "credential-required");
    assert.equal(JSON.stringify([first, rotated, revoked]).includes(TOKEN), false);
  } finally {
    fixture.cleanup();
  }
});

test("Agent source requires and releases the real Platform projection lock", async () => {
  const fixture = setup();
  const providerFixture = provider();
  try {
    const adapter = createAgentSourceIdentityAdapter({
      clock: () => NOW,
      credentialRoot: fixture.credentialRoot,
      enabled: true,
      fetchImpl: providerFixture.fetchImpl,
    });
    const first = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(first.state, "author-setup-required");

    rmSync(path.join(fixture.credentialRoot, "projection.lock"));
    const missing = await adapter.inspect({ repoRoot: fixture.repoRoot, session: fixture.session });
    assert.equal(missing.state, "credential-required");
    assert.equal(missing.reason_code, "agent_source_projection_lock_missing");
    assert.equal(JSON.stringify([first, missing]).includes(TOKEN), false);
  } finally {
    fixture.cleanup();
  }
});

test("Agent source fails closed on expiry, suspension, binding drift, and broad provider scope", async () => {
  for (const scenario of ["expired", "suspended", "binding", "broad-scope"]) {
    const fixture = setup();
    const providerFixture = provider({ broadScope: scenario === "broad-scope" });
    try {
      const adapter = testAdapter(fixture, providerFixture);
      await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
      writeFileSync(path.join(fixture.repoRoot, "source.txt"), `${scenario}\n`);
      git(fixture.repoRoot, "add", "source.txt");
      git(fixture.repoRoot, "commit", "-m", `Exercise ${scenario}`);
      providerFixture.setHead(git(fixture.repoRoot, "rev-parse", "HEAD"));
      if (scenario === "expired") {
        fixture.writeCredential({ ...fixture.credential, token_expires_at: "2026-09-12T12:10:00Z" });
      } else if (scenario === "suspended") {
        writeFileSync(path.join(fixture.credentialRoot, "suspended"), "{}\n", { mode: 0o600 });
      } else if (scenario === "binding") {
        fixture.writeCredential({ ...fixture.credential, branch: "feature/wrong" });
      }
      await assert.rejects(
        adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session }),
        (error) => {
          assert.equal(error instanceof AgentSourceIdentityError, true);
          assert.equal(JSON.stringify(error).includes(TOKEN), false);
          return true;
        },
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("Agent source rejects human-authored source and non-human merge authority", async () => {
  const fixture = setup();
  const providerFixture = provider();
  try {
    writeFileSync(path.join(fixture.repoRoot, "source.txt"), "human change\n");
    git(fixture.repoRoot, "add", "source.txt");
    git(fixture.repoRoot, "commit", "-m", "Human-authored change");
    providerFixture.setHead(git(fixture.repoRoot, "rev-parse", "HEAD"));
    const adapter = testAdapter(fixture, providerFixture);
    await assert.rejects(
      adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session }),
      { code: "agent_source_commit_identity_mismatch" },
    );

    const mergeAdapter = testAdapter(fixture, providerFixture, {
      execFileSyncImpl(executable, args, options) {
        if (executable === "gh" && args[0] === "api") return "someone-else\n";
        return execFileSync(executable, args, options);
      },
    });
    assert.throws(
      () => mergeAdapter.assertHumanMergeAuthority({ repoRoot: fixture.repoRoot }),
      { code: "agent_source_human_merge_authority_mismatch" },
    );
  } finally {
    fixture.cleanup();
  }
});

test("Agent source accepts only verified protected-base history outside Gary's commits", async t => {
  for (const scenario of ["current-protected-base", "unprotected-base", "advanced-again", "unapproved-source"]) {
    await t.test(scenario, async () => {
      const fixture = setup();
      const { repoRoot, session } = fixture;
      try {
        await testAdapter(fixture, provider()).prepare({ repoRoot, session });
        writeFileSync(path.join(repoRoot, "source.txt"), "Gary change\n");
        git(repoRoot, "add", "source.txt");
        git(repoRoot, "commit", "-m", "Implement source change");
        const priorHead = git(repoRoot, "rev-parse", "HEAD");
        const receiver = path.join(path.dirname(repoRoot), "receiver.git");
        git(repoRoot, "init", "--bare", receiver);
        git(repoRoot, "push", receiver, `${priorHead}:refs/heads/${session.landing_unit.branch}`);

        git(repoRoot, "switch", "main");
        writeFileSync(path.join(repoRoot, "upstream.txt"), "Reviewed upstream change\n");
        git(repoRoot, "add", "upstream.txt");
        const upstream = () => git(repoRoot, "-c", "user.name=GitHub", "-c",
          "user.email=noreply@github.com", "commit", "-m", "Merge reviewed change");
        upstream();
        const inherited = git(repoRoot, "rev-parse", "HEAD");
        if (scenario === "advanced-again") {
          writeFileSync(path.join(repoRoot, "upstream.txt"), "Newer protected base\n");
          git(repoRoot, "add", "upstream.txt");
          upstream();
        }
        const currentBase = git(repoRoot, "rev-parse", "HEAD");
        // The local tracking ref alone must never establish trusted history.
        git(repoRoot, "update-ref", "refs/remotes/origin/main", inherited);
        git(repoRoot, "switch", session.landing_unit.branch);
        git(repoRoot, "merge", "--no-ff", "--no-edit", inherited);
        if (scenario === "unapproved-source") {
          writeFileSync(path.join(repoRoot, "source.txt"), "Unauthorized change\n");
          git(repoRoot, "add", "source.txt");
          git(repoRoot, "-c", "user.name=Other", "-c", "user.email=other@example.test",
            "commit", "-m", "Change outside the admitted author");
        }
        const head = git(repoRoot, "rev-parse", "HEAD");
        const providerFixture = provider({
          canonicalBranch: { name: "main", protected: scenario !== "unprotected-base", commit: { sha: currentBase } },
          existingPullRequestHead: head,
        });
        providerFixture.setHead(head);
        let pushes = 0;
        const adapter = testAdapter(fixture, providerFixture, {
          onPush({ args }) {
            pushes++;
            assert.equal(args.at(-1), `${head}:refs/heads/${session.landing_unit.branch}`);
            assert.equal(args.some(arg => arg.startsWith("--force")), false);
            git(repoRoot, "push", receiver, args.at(-1));
          },
        });
        if (scenario === "current-protected-base") {
          const result = await adapter.publish({ repoRoot, session });
          assert.equal(result.state, "published");
          assert.equal(pushes, 1);
          assert.equal(git(receiver, "rev-parse", `refs/heads/${session.landing_unit.branch}`), head);
          assert.equal(result.fetched_base, session.landing_unit.base_commit);
          assert.equal(providerFixture.calls.some(call => call.method === "POST" && call.path.endsWith("/pulls")), false);
        } else {
          await assert.rejects(adapter.publish({ repoRoot, session }), { code: "agent_source_commit_identity_mismatch" });
          assert.equal(pushes, 0);
          assert.equal(git(receiver, "rev-parse", `refs/heads/${session.landing_unit.branch}`), priorHead);
        }
      } finally {
        fixture.cleanup();
      }
    });
  }
});


test("native source registration authorizes real publication with its own reference and no synthetic Git Inventory", async t => {
  const fixture = setup(); t.after(fixture.cleanup);
  fixture.session.owner_repo = "canonical-project-key";
  const repository = { full_name: "mfshaf7-workspace/different-physical-name", id: 123456789 };
  fixture.writeCredential({ ...fixture.credential, repository: repository.full_name, repository_id: repository.id, installation_id: 172173010 });
  const providerFixture = provider({ repositoryFullName: repository.full_name, repositoryId: repository.id });
  let current = instanceSourceProof({ fullName: repository.full_name, repositoryId: String(repository.id) }).source_authority;
  const reader = ({ ownerRepo }) => ({ owner_repo: ownerRepo, repository, source_authority: current,
    instance_record: instanceSourceReference(current, "ordinary-source") });
  let pushes = 0;
  const adapter = testAdapter(fixture, providerFixture, { repositoryReader: reader, onPush: () => pushes++ });
  const ready = await adapter.inspectRepositoryAdmission({ session: fixture.session });
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.authority.instance_record, instanceSourceReference(current, "ordinary-source"));
  assert.equal(ready.authority.inventory_revision, undefined); assert.equal(ready.authority.inventory_digest, undefined);
  await adapter.prepare({ repoRoot: fixture.repoRoot, session: fixture.session });
  writeFileSync(path.join(fixture.repoRoot, "source.txt"), "Synthetic internal project source\n");
  git(fixture.repoRoot, "add", "source.txt"); git(fixture.repoRoot, "commit", "-m", "Synthetic source");
  providerFixture.setHead(git(fixture.repoRoot, "rev-parse", "HEAD"));
  const published = await adapter.publish({ repoRoot: fixture.repoRoot, session: fixture.session });
  assert.equal(published.state, "published"); assert.equal(pushes, 1); assert.equal(JSON.stringify(published).includes(TOKEN), false);
  // Provider checks may outlive an operator's internal registration change.
  const fetch = providerFixture.fetchImpl;
  providerFixture.fetchImpl = async (...args) => {
    const response = await fetch(...args);
    current = instanceSourceProof({ fullName: repository.full_name, repositoryId: String(repository.id), version: 4 }).source_authority;
    return response;
  };
  const changed = testAdapter(fixture, providerFixture, { repositoryReader: reader, onPush: () => pushes++ });
  await assert.rejects(changed.publish({ repoRoot: fixture.repoRoot, session: fixture.session }), { code: "agent_source_repository_authority_unavailable" });
  assert.equal(pushes, 1);
});
