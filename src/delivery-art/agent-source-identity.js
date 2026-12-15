import { execFileSync, spawn } from "node:child_process";
import { assertInstanceSourceProof, instanceSourceReference } from "../instance-records/source-proof.js";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { canonicalDigest } from "./canonical-json.js";
import { bootstrapCredentialProjection } from "../repository-owner-bootstrap/credentials.js";
import { assertBootstrapSourceSession, bootstrapSourceChangeSet } from "../repository-owner-bootstrap/session.js";
import { assertOwnerSetupAuthority } from "../repository-owner-bootstrap/scaffold.js";

const ASKPASS_PATH = fileURLToPath(
  new URL("../../scripts/agent_source_git_askpass.mjs", import.meta.url),
);
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const CONTRACT_PATH = fileURLToPath(
  new URL(
    "../../contracts/delivery-art-work-session/agent-source-identity.json",
    import.meta.url,
  ),
);
const EXPECTED_PLATFORM_PROJECTION = Object.freeze({
  digest: "sha256:5d5012280d8abb5494b5604d6540e195027562966fe0ec204d593925d34b0a85",
  path: "security/agent-source-identity.yaml",
  repo: "platform-engineering",
  revision: "72c3b13cf20329aaff34146c587fe2969b9d9a03",
});
const EXPECTED_INSTALLATION_ACCOUNTS = Object.freeze([
  { login: "mfshaf7", id: 244414185, type: "User", installation_id: 160815600 },
  { login: "mfshaf7-workspace", id: 322605984, type: "Organization", installation_id: 172173010 },
]);
const EXPECTED_REPOSITORY_INVENTORY = Object.freeze({
  digest: "sha256:94aeb6a58b5bcea176b629546df1577971c94c69516c7b8be544e676cc9fc342",
  lifecycle: "active",
  path: "contracts/repos.yaml",
  posture: "active",
  repo: "workspace-governance",
  revision: "65e5347f6e2c97805e99cd0e647a32ec314d85a4",
});
const EXPECTED_REPOSITORIES = Object.freeze([
  ["mfshaf7/workspace-governance", 1212447211],
  ["mfshaf7/workspace-governance-control-fabric", 1225028095],
  ["mfshaf7/context-governance-gateway", 1229561793],
  ["mfshaf7/workspace-prototype-studio", 1231020532],
  ["mfshaf7/governance-operations-console", 1317781281],
  ["mfshaf7/platform-engineering", 1195328534],
  ["mfshaf7/security-architecture", 1199398992],
  ["mfshaf7/openclaw-runtime-distribution", 1211058298],
  ["mfshaf7/openclaw-host-bridge", 1194541500],
  ["mfshaf7/openclaw-telegram-enhanced", 1191638177],
  ["mfshaf7/operator-orchestration-service", 1213863054],
]);
const CREDENTIAL_FIELDS = new Set([
  "schema_version",
  "identity_id",
  "logical_agent_id",
  "provider_principal",
  "app_id",
  "installation_id",
  "repository",
  "repository_id",
  "landing_unit_id",
  "branch",
  "fetched_base",
  "human_reviewer_id",
  "token",
  "token_expires_at",
]);

export class AgentSourceIdentityError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "AgentSourceIdentityError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new AgentSourceIdentityError(code, message, details);
}

function command(execFileSyncImpl, executable, args, options = {}) {
  try {
    return String(execFileSyncImpl(executable, args, {
      cwd: options.cwd,
      encoding: "utf8",
      env: options.env,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }) ?? "").trim();
  } catch (error) {
    const detail = String(error?.stderr ?? error?.stdout ?? error?.message ?? "")
      .trim();
    fail(
      "agent_source_command_failed",
      `${path.basename(executable)} ${args[0] ?? "command"} failed.`,
      detail ? { detail: detail.slice(0, 500) } : null,
    );
  }
}

function assertPrivatePath(target, kind, expectedMode) {
  if (!existsSync(target)) {
    fail(`agent_source_${kind}_missing`, `Agent source ${kind} is unavailable.`);
  }
  const info = lstatSync(target);
  if (info.isSymbolicLink()) {
    fail(`agent_source_${kind}_unsafe`, `Agent source ${kind} cannot be a symlink.`);
  }
  const actualMode = statSync(target).mode & 0o777;
  if ((actualMode & 0o077) !== 0 || actualMode > expectedMode) {
    fail(
      `agent_source_${kind}_unsafe`,
      `Agent source ${kind} has unsafe file permissions.`,
    );
  }
  return info;
}

function validateContract(contract) {
  const errors = [];
  if (canonicalDigest(contract?.identity?.installation_accounts ?? null) !== canonicalDigest(EXPECTED_INSTALLATION_ACCOUNTS)) {
    errors.push("installation_accounts");
  }
  if (contract?.schema_version !== 1) errors.push("schema_version");
  if (contract?.owner_repo !== "operator-orchestration-service") errors.push("owner_repo");
  if (contract?.activation_work_item_id !== "work-item-1137") errors.push("activation_work_item_id");
  if (contract?.runtime?.reread_per_action !== true) errors.push("reread_per_action");
  if (contract?.source_boundary?.one_repository_per_session !== true) {
    errors.push("one_repository_per_session");
  }
  if (contract?.source_boundary?.human_approval_and_merge_required !== true) {
    errors.push("human_approval_and_merge_required");
  }
  if (contract?.source_boundary?.ambient_human_credential_fallback !== false) {
    errors.push("ambient_human_credential_fallback");
  }
  if (!Array.isArray(contract?.repositories) || contract.repositories.length === 0) {
    errors.push("repositories");
  }
  if (errors.length > 0) {
    fail(
      "agent_source_contract_invalid",
      `Agent source consumer contract is invalid: ${errors.join(", ")}.`,
    );
  }
  const platformProjection = contract.authority?.platform_definition;
  if (
    Object.entries(EXPECTED_PLATFORM_PROJECTION)
      .some(([field, value]) => platformProjection?.[field] !== value)
  ) {
    fail(
      "agent_source_repository_projection_stale",
      "The Agent source repository projection is not pinned to the accepted Platform definition.",
      {
        expected_revision: EXPECTED_PLATFORM_PROJECTION.revision,
        observed_revision: platformProjection?.revision ?? null,
      },
    );
  }
  const inventory = contract.authority?.repository_inventory;
  if (inventory?.lifecycle !== "active" || inventory?.posture !== "active") {
    fail(
      "agent_source_repository_projection_retired",
      "The Agent source repository inventory authority is not active.",
      {
        lifecycle: inventory?.lifecycle ?? null,
        posture: inventory?.posture ?? null,
      },
    );
  }
  if (
    Object.entries(EXPECTED_REPOSITORY_INVENTORY)
      .some(([field, value]) => inventory?.[field] !== value)
  ) {
    fail(
      "agent_source_repository_projection_stale",
      "The Agent source repository projection is not pinned to the accepted Workspace inventory.",
      {
        expected_revision: EXPECTED_REPOSITORY_INVENTORY.revision,
        observed_revision: inventory?.revision ?? null,
      },
    );
  }
  const observedRepositories = contract.repositories.map((entry) => [
    entry?.full_name,
    entry?.id,
  ]);
  if (
    observedRepositories.length !== EXPECTED_REPOSITORIES.length ||
    observedRepositories.some((entry, index) =>
      entry[0] !== EXPECTED_REPOSITORIES[index][0] ||
      entry[1] !== EXPECTED_REPOSITORIES[index][1])
  ) {
    const expectedNames = EXPECTED_REPOSITORIES.map(([name]) => name);
    const observedNames = observedRepositories.map(([name]) => name);
    fail(
      "agent_source_repository_projection_mismatch",
      "The Agent source repository set does not match the accepted active owner inventory.",
      {
        extra_repositories: observedNames.filter((name) => !expectedNames.includes(name)),
        missing_repositories: expectedNames.filter((name) => !observedNames.includes(name)),
      },
    );
  }
  return contract;
}

function loadContract(contractPath) {
  let content;
  try {
    content = readFileSync(contractPath, "utf8");
  } catch (error) {
    fail(
      "agent_source_repository_projection_unavailable",
      "The Agent source repository projection is unavailable.",
    );
  }
  try {
    return validateContract(JSON.parse(content));
  } catch (error) {
    if (error instanceof AgentSourceIdentityError) throw error;
    fail(
      "agent_source_repository_projection_invalid",
      "The Agent source repository projection is invalid.",
    );
  }
}

function legacyRepositoryForOwner(contract, ownerRepo) {
  return contract.repositories.find((item) => item.full_name === `mfshaf7/${ownerRepo}`) ?? null;
}

export function readLegacySourceRepository(ownerRepo, contractPath = CONTRACT_PATH) {
  return legacyRepositoryForOwner(loadContract(contractPath), ownerRepo);
}

function sessionDirectory(root, landingUnitId) {
  const digest = createHash("sha256").update(landingUnitId).digest("hex").slice(0, 24);
  return path.join(root, "sessions", digest);
}

function expectedRepository(contract, ownerRepo) {
  if (contract.resolved_repository) {
    if (contract.resolved_repository.owner_repo !== ownerRepo) fail("agent_source_repository_not_admitted", "Canonical source binding belongs to another owner.");
    return contract.resolved_repository.repository;
  }
  const fullName = `mfshaf7/${ownerRepo}`;
  const match = contract.repositories.filter((entry) => entry.full_name === fullName);
  if (match.length !== 1) {
    fail(
      "agent_source_repository_not_admitted",
      "The owner repository is outside the admitted Agent source set.",
      { owner_repo: ownerRepo },
    );
  }
  return match[0];
}

function assertSession(contract, session) {
  const branchPattern = new RegExp(contract.source_boundary.allowed_branch_pattern);
  if (
    !session?.landing_unit_id ||
    !session?.owner_repo ||
    !session?.landing_unit ||
    !COMMIT_PATTERN.test(session.landing_unit.base_commit ?? "") ||
    session.landing_unit.branch === contract.source_boundary.canonical_branch ||
    !branchPattern.test(session.landing_unit.branch ?? "")
  ) {
    fail("agent_source_session_invalid", "Work-session source binding is invalid.");
  }
  return expectedRepository(contract, session.owner_repo);
}

function readCredential({ clock, contract, credentialRoot, session, credentialPurpose = null }) {
  assertPrivatePath(credentialRoot, "runtime_root", 0o700);
  if (existsSync(path.join(credentialRoot, contract.runtime.suspension_filename))) {
    fail("agent_source_identity_suspended", "Agent source identity is suspended.");
  }
  const directory = sessionDirectory(credentialRoot, session.landing_unit_id);
  assertPrivatePath(directory, "session_directory", 0o700);
  const credentialPath = path.join(directory, contract.runtime.credential_filename);
  assertPrivatePath(credentialPath, "credential", 0o600);
  let credential;
  try {
    credential = JSON.parse(readFileSync(credentialPath, "utf8"));
  } catch {
    fail("agent_source_credential_invalid", "Agent source credential is invalid.");
  }
  const expectedFields = new Set(CREDENTIAL_FIELDS);
  if (credentialPurpose) {
    for (const field of Object.keys(credentialPurpose)) expectedFields.add(field);
  }
  if (
    !credential ||
    Array.isArray(credential) ||
    new Set(Object.keys(credential)).size !== expectedFields.size ||
    [...expectedFields].some((field) => !Object.hasOwn(credential, field)) ||
    (credentialPurpose && Object.entries(credentialPurpose).some(([field, expected]) => credential[field] !== expected)) ||
    typeof credential.token !== "string" ||
    !credential.token
  ) {
    fail("agent_source_credential_invalid", "Agent source credential has an invalid shape.");
  }
  const repository = assertSession(contract, session);
  const expected = {
    schema_version: 1,
    identity_id: contract.identity.identity_id,
    logical_agent_id: contract.identity.logical_agent_id,
    provider_principal: contract.identity.provider_principal,
    app_id: contract.identity.app_id,
    installation_id: contract.identity.installation_id,
    repository: repository.full_name,
    repository_id: repository.id,
    landing_unit_id: session.landing_unit_id,
    branch: session.landing_unit.branch,
    fetched_base: session.landing_unit.base_commit,
    human_reviewer_id: contract.identity.human_reviewer_id,
  };
  const mismatch = Object.entries(expected).find(
    ([field, value]) => credential[field] !== value,
  );
  if (mismatch) {
    fail(
      "agent_source_credential_binding_mismatch",
      "Agent source credential does not match the admitted work session.",
      { field: mismatch[0] },
    );
  }
  const expiresAt = Date.parse(credential.token_expires_at);
  if (!Number.isFinite(expiresAt)) {
    fail("agent_source_credential_invalid", "Agent source credential expiry is invalid.");
  }
  const remainingSeconds = (expiresAt - clock().getTime()) / 1000;
  if (remainingSeconds <= contract.runtime.rotate_before_expiry_seconds) {
    fail(
      "agent_source_credential_rotation_required",
      "Agent source credential is expired or inside its required rotation window.",
      { authorization_expires_at: credential.token_expires_at },
    );
  }
  return { credential, credentialPath, repository };
}

function safeIdentityProjection(contract, session, credential = null) {
  const repository = expectedRepository(contract, session.owner_repo);
  return {
    identity_id: contract.identity.identity_id,
    logical_agent_id: contract.identity.logical_agent_id,
    display_name: contract.identity.display_name,
    provider_principal: contract.identity.provider_principal,
    definition_digest: contract.authority.platform_definition.digest,
    app_id: contract.identity.app_id,
    installation_id: contract.identity.installation_id,
    repository: repository.full_name,
    repository_id: repository.id,
    landing_unit_id: session.landing_unit_id,
    branch: session.landing_unit.branch,
    fetched_base: session.landing_unit.base_commit,
    human_reviewer_id: contract.identity.human_reviewer_id,
    git_author_name: contract.identity.git_author_name,
    git_author_email: contract.identity.git_author_email,
    authorization_expires_at: credential?.token_expires_at ?? null,
  };
}

function safeRuntimeProjection(contract, session) {
  const slot = createHash("sha256")
    .update(session.landing_unit_id)
    .digest("hex")
    .slice(0, 24);
  return {
    credential_ref:
      `env://${contract.runtime.credential_root_env}/sessions/${slot}/${contract.runtime.credential_filename}`,
    profile_id: contract.runtime.profile_id,
    secret_values_embedded: false,
  };
}

async function withProjectionLock(lockPath, operation, { spawnImpl = spawn } = {}) {
  assertPrivatePath(lockPath, "projection_lock", 0o600);
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      "flock",
      [
        "--exclusive",
        "--timeout",
        "10",
        lockPath,
        process.execPath,
        "-e",
        "process.stdout.write('locked\\n'); process.stdin.resume();",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let lockAcquired = false;
    let operationComplete = false;
    let operationResult;
    let operationError;
    let output = "";
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.stdout.on("data", async (chunk) => {
      if (lockAcquired) return;
      output += chunk;
      if (!output.includes("locked\n")) return;
      lockAcquired = true;
      try {
        operationResult = await operation();
      } catch (error) {
        operationError = error;
      } finally {
        operationComplete = true;
        child.stdin.end();
      }
    });
    child.once("error", (error) => {
      if (lockAcquired) return;
      reject(new AgentSourceIdentityError(
        "agent_source_projection_lock_unavailable",
        "Agent source projection lock is unavailable.",
        { cause: error.code ?? "spawn_failed" },
      ));
    });
    child.once("exit", (code) => {
      if (!lockAcquired || !operationComplete || code !== 0) {
        reject(new AgentSourceIdentityError(
          "agent_source_projection_lock_unavailable",
          "Agent source projection lock could not be acquired.",
          { exit_code: code, detail: errors.trim().slice(0, 200) || null },
        ));
        return;
      }
      if (operationError) reject(operationError);
      else resolve(operationResult);
    });
  });
}

async function providerRequest(fetchImpl, credential, pathname, options = {}) {
  const response = await fetchImpl(new URL(pathname, "https://api.github.com"), {
    method: options.method ?? "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${credential.token}`,
      "content-type": "application/json",
      "user-agent": "operator-orchestration-service-agent-source",
      "x-github-api-version": "2022-11-28",
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!response.ok) {
    fail(
      "agent_source_provider_request_failed",
      "GitHub rejected the bounded Agent source request.",
      { method: options.method ?? "GET", path: pathname, status: response.status },
    );
  }
  return response.status === 204 ? null : response.json();
}

async function assertProviderScope(fetchImpl, credential, repository) {
  const result = await providerRequest(fetchImpl, credential, "/installation/repositories");
  const repositories = result?.repositories ?? [];
  if (
    result?.total_count !== 1 ||
    repositories.length !== 1 ||
    repositories[0]?.id !== repository.id ||
    repositories[0]?.full_name !== repository.full_name
  ) {
    fail(
      "agent_source_provider_scope_mismatch",
      "Provider token scope does not match the exact admitted repository.",
    );
  }
}

function sourceDescendsFrom(git, base, head) {
  try {
    git(["--no-replace-objects", "merge-base", "--is-ancestor", base, head]);
    return true;
  } catch {
    return false;
  }
}

function inspectSource(execFileSyncImpl, repoRoot, session) {
  const git = (args) => command(execFileSyncImpl, "git", args, { cwd: repoRoot });
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["status", "--porcelain"]);
  if (branch !== session.landing_unit.branch) {
    fail("agent_source_branch_mismatch", "Worktree is not on the admitted branch.");
  }
  if (dirty) {
    fail("agent_source_worktree_dirty", "Agent source publish requires a clean worktree.");
  }
  if (!sourceDescendsFrom(git, session.landing_unit.base_commit, head)) {
    fail("agent_source_base_mismatch", "Source head does not descend from the fetched base.");
  }
  return { git, head };
}

function assertSourceCommitIdentities({ git, head }, base, contract) {
  const identities = git([
    "--no-replace-objects", "log",
    "--format=%H%x00%an%x00%ae%x00%cn%x00%ce",
    `${base}..${head}`,
  ]).split("\n").filter(Boolean);
  if (identities.length === 0) {
    fail("agent_source_change_missing", "Agent source publish requires a committed change.");
  }
  for (const row of identities) {
    const [commit, authorName, authorEmail, committerName, committerEmail] = row.split("\0");
    if (
      !COMMIT_PATTERN.test(commit ?? "") ||
      authorName !== contract.identity.git_author_name ||
      authorEmail !== contract.identity.git_author_email ||
      committerName !== contract.identity.git_author_name ||
      committerEmail !== contract.identity.git_author_email
    ) {
      fail(
        "agent_source_commit_identity_mismatch",
        "Every source commit must use the admitted Agent Git identity.",
        { commit: COMMIT_PATTERN.test(commit ?? "") ? commit : null },
      );
    }
  }
}

function configureAuthor(execFileSyncImpl, repoRoot, contract) {
  command(execFileSyncImpl, "git", ["config", "--local", "user.name", contract.identity.git_author_name], { cwd: repoRoot });
  command(execFileSyncImpl, "git", ["config", "--local", "user.email", contract.identity.git_author_email], { cwd: repoRoot });
  const name = command(execFileSyncImpl, "git", ["config", "--local", "--get", "user.name"], { cwd: repoRoot });
  const email = command(execFileSyncImpl, "git", ["config", "--local", "--get", "user.email"], { cwd: repoRoot });
  if (name !== contract.identity.git_author_name || email !== contract.identity.git_author_email) {
    fail("agent_source_git_author_mismatch", "Git author configuration did not match Agent Gary.");
  }
}

function authorReady(execFileSyncImpl, repoRoot, contract) {
  if (!repoRoot) return false;
  try {
    return (
      command(execFileSyncImpl, "git", ["config", "--local", "--get", "user.name"], { cwd: repoRoot }) === contract.identity.git_author_name &&
      command(execFileSyncImpl, "git", ["config", "--local", "--get", "user.email"], { cwd: repoRoot }) === contract.identity.git_author_email
    );
  } catch {
    return false;
  }
}

function pullRequestProjection(value) {
  return {
    base_ref: value?.base?.ref ?? null,
    head_commit: value?.head?.sha ?? null,
    number: value?.number ?? null,
    state: value?.merged_at
      ? "merged"
      : value?.state === "closed"
        ? "closed"
        : value?.draft
          ? "draft"
          : "open",
    url: value?.html_url ?? null,
    author: value?.user?.login ?? null,
  };
}

function pullRequestMatches({ contract, expectedBase, expectedHead, pullRequest }) {
  return (
    pullRequest.state === "open" &&
    pullRequest.head_commit === expectedHead &&
    pullRequest.base_ref === expectedBase &&
    pullRequest.author === contract.identity.provider_principal
  );
}

export function createAgentSourceIdentityAdapter({
  clock = () => new Date(),
  contractPath = CONTRACT_PATH,
  credentialRoot,
  enabled = false,
  execFileSyncImpl = execFileSync,
  fetchImpl = globalThis.fetch,
  lock = withProjectionLock,
  wait = delay,
  credentialPurpose = null,
  repositoryReader = null,
  bootstrapBoundary = null,
} = {}) {
  const bootstrap = bootstrapBoundary ? { ...bootstrapBoundary, session: structuredClone(bootstrapBoundary.session), plan: structuredClone(bootstrapBoundary.plan) } : null;
  if (bootstrap) {
    assertBootstrapSourceSession(bootstrap.session);
    bootstrapSourceChangeSet(bootstrap.plan, bootstrap.session);
    if (typeof bootstrap.readAuthority !== "function" || typeof bootstrap.assertCommittedSource !== "function" ||
        canonicalDigest(credentialPurpose) !== canonicalDigest(bootstrapCredentialProjection(bootstrap.session.subject))) {
      throw new Error("Bootstrap publication requires its exact trusted plan, current proposed reader and finite committed-source enforcement.");
    }
  } else if (credentialPurpose !== null && (
    credentialPurpose?.purpose !== "workflow-maintenance" ||
    typeof credentialPurpose.approval_ref !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9:/._#-]{2,255}$/.test(credentialPurpose.approval_ref) ||
    Object.keys(credentialPurpose).length !== 2
  )) throw new Error("Workflow maintenance requires its exact operator approval reference.");
  if (enabled && (!credentialRoot || !path.isAbsolute(credentialRoot))) {
    throw new Error("An absolute Agent source credential root is required when enabled.");
  }
  if (enabled && typeof fetchImpl !== "function") {
    throw new Error("fetchImpl is required when Agent source identity is enabled.");
  }

  function currentContract(session = null) {
    const contract = loadContract(contractPath);
    if (bootstrap && enabled) {
      const selected = session ?? bootstrap.session;
      if (canonicalDigest(assertBootstrapSourceSession(selected)) !== canonicalDigest(bootstrap.session)) fail("agent_source_bootstrap_session_changed", "Bootstrap identity cannot be borrowed by another source session.");
      try {
        const operation = selected.subject.operation ?? "bootstrap";
        const authority = assertOwnerSetupAuthority(bootstrap.readAuthority({ ownerRepo: selected.owner_repo,
          providerRepository: bootstrap.plan.provider_repository, intakeEntryRef: selected.subject.intake_entry_ref,
          inventoryEntryRef: selected.subject.inventory_entry_ref ?? null, operation }), operation);
        const binding = authority.provider_repository;
        const account = contract.identity.installation_accounts.find(item => item.login.toLowerCase() === binding.full_name.split("/")[0].toLowerCase());
        if (!account || authority.owner_repo !== selected.owner_repo ||
            canonicalDigest(operation === "configure-verification" ? authority.inventory_entry_ref : authority.intake_entry_ref) !== canonicalDigest(operation === "configure-verification" ? selected.subject.inventory_entry_ref : selected.subject.intake_entry_ref) ||
            canonicalDigest(binding) !== canonicalDigest(bootstrap.plan.provider_repository)) throw new Error();
        return { ...contract, identity: { ...contract.identity, installation_id: account.installation_id },
          resolved_repository: { owner_repo: selected.owner_repo,
            repository: { full_name: binding.full_name, id: Number(binding.provider_repository_id) }, proposed_authority: authority } };
      } catch {
        fail("agent_source_bootstrap_authority_unavailable", "Current proposed source-only authority does not match the exact bootstrap plan.");
      }
    }
    if (!enabled || repositoryReader === null || session === null) return contract;
    if (typeof repositoryReader !== "function") fail("agent_source_repository_authority_unavailable", "Canonical source repository reader is unavailable.");
    try {
      const legacy = legacyRepositoryForOwner(contract, session.owner_repo);
      const resolved = repositoryReader({ ownerRepo: session.owner_repo, legacyRepository: legacy });
      const repository = resolved?.repository;
      const account = contract.identity.installation_accounts.find((item) =>
        item.login.toLowerCase() === String(repository?.full_name ?? "").split("/")[0].toLowerCase());
      if (resolved?.owner_repo !== session.owner_repo || !account || !Number.isSafeInteger(repository.id) || repository.id <= 0) throw new Error();
      if (resolved.instance_record !== undefined) {
        const proof = assertInstanceSourceProof({ schema_version: 1, canonical_authority: resolved.source_authority?.canonical_authority,
          source_authority: resolved.source_authority }, { instanceId: resolved.instance_record.instance_id, ownerRepo: session.owner_repo, operation: "ordinary-source" });
        const reference = instanceSourceReference(proof, "ordinary-source");
        if (canonicalDigest(reference) !== canonicalDigest(resolved.instance_record) ||
            proof.provider_repository.full_name !== repository.full_name || Number(proof.provider_repository.provider_repository_id) !== repository.id ||
            resolved.inventory_revision !== undefined || resolved.inventory_digest !== undefined ||
            contract.repositories.some(item => item.id === repository.id || item.full_name.toLowerCase() === repository.full_name.toLowerCase())) throw new Error();
        const { repository_inventory: _legacyInventory, ...authority } = contract.authority;
        return { ...contract, identity: { ...contract.identity, installation_id: account.installation_id }, resolved_repository: resolved,
          authority: { ...authority, instance_record: reference } };
      }
      if (resolved.source_authority !== undefined || !COMMIT_PATTERN.test(resolved.inventory_revision ?? "") ||
          !/^sha256:[0-9a-f]{64}$/.test(resolved.inventory_digest ?? "")) throw new Error();
      return { ...contract, identity: { ...contract.identity, installation_id: account.installation_id },
        resolved_repository: resolved, authority: { ...contract.authority,
          repository_inventory: { ...contract.authority.repository_inventory,
            revision: resolved.inventory_revision, digest: resolved.inventory_digest } } };
    } catch {
      fail("agent_source_repository_authority_unavailable", "Current canonical source admission is unavailable or does not bind an approved installation.");
    }
  }

  async function inspectRepositoryAdmission({ session }) {
    try {
      const contract = currentContract(session);
      const repository = assertSession(contract, session);
      if (bootstrap) return { state: "bootstrap-only", owner_repo: session.owner_repo, repository: repository.full_name,
        repository_id: repository.id, intake_entry_ref: structuredClone(session.subject.intake_entry_ref),
        ordinary_source_eligible: false, model_writes_allowed: false, canonical_mutation: false, runtime_activation: false };
      return {
        authority: {
          ...(contract.authority.instance_record ? { instance_record: structuredClone(contract.authority.instance_record) } : {
            inventory_digest: contract.authority.repository_inventory.digest,
            inventory_revision: contract.authority.repository_inventory.revision,
          }),
          platform_definition_digest: contract.authority.platform_definition.digest,
          platform_definition_revision: contract.authority.platform_definition.revision,
        },
        owner_repo: session.owner_repo,
        repository: repository.full_name,
        repository_id: repository.id,
        state: "ready",
      };
    } catch (error) {
      if (!(error instanceof AgentSourceIdentityError)) throw error;
      return {
        authority: null,
        owner_repo: session?.owner_repo ?? null,
        reason: error.message,
        reason_code: error.code,
        state: "blocked",
      };
    }
  }

  async function inspect({ repoRoot = null, session }) {
    const contract = currentContract(session);
    if (!enabled) return { state: "inactive" };
    assertSession(contract, session);
    const projection = safeIdentityProjection(contract, session);
    try {
      const value = await lock(
        path.join(credentialRoot, contract.runtime.lock_filename),
        async () => readCredential({ clock, contract, credentialRoot, session, credentialPurpose }),
      );
      return {
        ...projection,
        state: authorReady(execFileSyncImpl, repoRoot, contract)
          ? "ready"
          : "author-setup-required",
        authorization_expires_at: value.credential.token_expires_at,
      };
    } catch (error) {
      if (!(error instanceof AgentSourceIdentityError)) throw error;
      const state = error.code === "agent_source_identity_suspended"
        ? "suspended"
        : [
            "agent_source_credential_missing",
            "agent_source_session_directory_missing",
            "agent_source_runtime_root_missing",
            "agent_source_credential_rotation_required",
            "agent_source_projection_lock_missing",
            "agent_source_projection_lock_unavailable",
          ].includes(error.code)
          ? "credential-required"
          : "invalid";
      return { ...projection, state, reason_code: error.code };
    }
  }

  function reviewPolicy({ session }) {
    const contract = currentContract(session);
    assertSession(contract, session);
    const repository = expectedRepository(contract, session.owner_repo);
    return {
      repository: repository.full_name,
      required_reviewer_id: contract.identity.human_reviewer_id,
      source_author_id: contract.identity.provider_principal,
    };
  }

  async function preflight({ session }) {
    const contract = currentContract(session);
    if (!enabled) {
      return {
        identity: { state: "inactive" },
        provider: { state: "inactive" },
        runtime: {
          credential_ref: null,
          profile_id: contract.runtime.profile_id,
          secret_values_embedded: false,
        },
      };
    }
    assertSession(contract, session);
    const identity = safeIdentityProjection(contract, session);
    const runtime = safeRuntimeProjection(contract, session);
    try {
      const value = await lock(
        path.join(credentialRoot, contract.runtime.lock_filename),
        async () => readCredential({ clock, contract, credentialRoot, session, credentialPurpose }),
      );
      await assertProviderScope(fetchImpl, value.credential, value.repository);
      return {
        identity: {
          ...identity,
          authorization_expires_at: value.credential.token_expires_at,
          state: "ready",
        },
        provider: {
          installation_id: contract.identity.installation_id,
          repository: value.repository.full_name,
          repository_id: value.repository.id,
          state: "ready",
        },
        runtime,
      };
    } catch (error) {
      if (!(error instanceof AgentSourceIdentityError)) throw error;
      const state = error.code === "agent_source_identity_suspended"
        ? "suspended"
        : [
            "agent_source_credential_missing",
            "agent_source_session_directory_missing",
            "agent_source_runtime_root_missing",
            "agent_source_credential_rotation_required",
            "agent_source_projection_lock_missing",
            "agent_source_projection_lock_unavailable",
          ].includes(error.code)
          ? "credential-required"
          : "invalid";
      return {
        identity: { ...identity, reason_code: error.code, state },
        provider: { reason_code: error.code, state: "unavailable" },
        runtime,
      };
    }
  }

  async function prepare({ repoRoot, session }) {
    const contract = currentContract(session);
    if (!enabled) return { state: "inactive" };
    assertSession(contract, session);
    configureAuthor(execFileSyncImpl, repoRoot, contract);
    const body = {
      ...safeIdentityProjection(contract, session),
      action: "configure-exact-git-author",
      outcome: "prepared",
      recorded_at: clock().toISOString(),
      secret_values_embedded: false,
    };
    return { ...body, receipt_digest: canonicalDigest(body), state: "author-ready" };
  }

  async function publish({ repoRoot, session }) {
    const contract = currentContract(session);
    if (!enabled) {
      fail("agent_source_identity_inactive", "Agent source identity is not active.");
    }
    assertSession(contract, session);
    configureAuthor(execFileSyncImpl, repoRoot, contract);
    const source = inspectSource(execFileSyncImpl, repoRoot, session);
    let sourceIdentityError = null;
    const canonicalBranch = contract.source_boundary.canonical_branch;
    try {
      assertSourceCommitIdentities(source, session.landing_unit.base_commit, contract);
    } catch (error) {
      if (error.code !== "agent_source_commit_identity_mismatch" || bootstrap ||
          credentialPurpose !== null || session.landing_unit.base_ref !== `origin/${canonicalBranch}`) {
        throw error;
      }
      sourceIdentityError = error;
    }
    if (bootstrap) await bootstrap.assertCommittedSource({ repoRoot, session, headCommit: source.head });
    return lock(
      path.join(credentialRoot, contract.runtime.lock_filename),
      async () => {
        const { credential, credentialPath, repository } = readCredential({
          clock,
          contract,
          credentialRoot,
          session,
          credentialPurpose,
        });
        await assertProviderScope(fetchImpl, credential, repository);
        if (sourceIdentityError) {
          const branch = await providerRequest(fetchImpl, credential,
            `/repos/${repository.full_name}/branches/${encodeURIComponent(canonicalBranch)}`);
          const currentBase = branch?.commit?.sha;
          if (branch?.name !== canonicalBranch || branch.protected !== true ||
              !COMMIT_PATTERN.test(currentBase ?? "") || currentBase === session.landing_unit.base_commit ||
              !sourceDescendsFrom(source.git, session.landing_unit.base_commit, currentBase) ||
              !sourceDescendsFrom(source.git, currentBase, source.head)) {
            throw sourceIdentityError;
          }
          // Exclude only history reachable through the current, provider-verified
          // protected base. Keep the original source lease and check every new commit.
          assertSourceCommitIdentities(source, currentBase, contract);
        }
        if (repositoryReader !== null) {
          const fresh = currentContract(session);
          const binding = expectedRepository(fresh, session.owner_repo);
          if (binding.id !== repository.id || binding.full_name !== repository.full_name ||
              fresh.identity.installation_id !== contract.identity.installation_id ||
              canonicalDigest(fresh.authority.instance_record ?? null) !== canonicalDigest(contract.authority.instance_record ?? null)) {
            fail("agent_source_repository_authority_unavailable", "Canonical source admission changed before publication.");
          }
        }
        if (bootstrap) {
          currentContract(session);
          await bootstrap.assertCommittedSource({ repoRoot, session, headCommit: source.head });
        }
        const environment = {
          ...process.env,
          GIT_ASKPASS: ASKPASS_PATH,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_TERMINAL_PROMPT: "0",
          OOS_AGENT_SOURCE_CREDENTIAL_FILE: credentialPath,
        };
        const remote = `https://github.com/${repository.full_name}.git`;
        const pushReport = command(
          execFileSyncImpl,
          "git",
          [
            "push",
            "--porcelain",
            remote,
            `${source.head}:refs/heads/${session.landing_unit.branch}`,
          ],
          { cwd: repoRoot, env: environment },
        );
        const refPath = `/repos/${repository.full_name}/git/ref/heads/${session.landing_unit.branch
          .split("/").map(encodeURIComponent).join("/")}`;
        const remoteRef = await providerRequest(fetchImpl, credential, refPath);
        if (remoteRef?.object?.sha !== source.head) {
          fail("agent_source_pushed_head_mismatch", "Provider branch head does not match the pushed source head.");
        }
        command(execFileSyncImpl, "git", ["update-ref", `refs/remotes/origin/${session.landing_unit.branch}`, source.head], { cwd: repoRoot });
        command(execFileSyncImpl, "git", ["config", `branch.${session.landing_unit.branch}.remote`, "origin"], { cwd: repoRoot });
        command(execFileSyncImpl, "git", ["config", `branch.${session.landing_unit.branch}.merge`, `refs/heads/${session.landing_unit.branch}`], { cwd: repoRoot });

        const owner = repository.full_name.split("/", 1)[0];
        const query = new URLSearchParams({
          state: "all",
          head: `${owner}:${session.landing_unit.branch}`,
          base: session.landing_unit.base_ref.replace(/^origin\//, ""),
          per_page: "10",
        });
        const existing = await providerRequest(
          fetchImpl,
          credential,
          `/repos/${repository.full_name}/pulls?${query}`,
        );
        if (!Array.isArray(existing)) {
          fail(
            "agent_source_provider_response_invalid",
            "GitHub returned an invalid pull-request collection.",
          );
        }
        const openReviews = existing.filter((review) => review.state === "open");
        if (openReviews.length > 1) {
          fail("agent_source_pull_request_ambiguous", "More than one pull request matches the admitted branch.");
        }
        let pullRequest = openReviews[0] ?? null;
        if (!pullRequest) {
          const title = command(execFileSyncImpl, "git", ["log", "-1", "--pretty=%s", source.head], { cwd: repoRoot });
          pullRequest = await providerRequest(
            fetchImpl,
            credential,
            `/repos/${repository.full_name}/pulls`,
            {
              method: "POST",
              body: {
                title,
                head: session.landing_unit.branch,
                base: session.landing_unit.base_ref.replace(/^origin\//, ""),
                body:
                  `Implements ${session.subject?.kind === "prototype" ? session.subject.prototype_id : session.subject?.kind === "repository-bootstrap" ? `trusted owner bootstrap for ${session.owner_repo}` : session.covered_work_item_ids.join(", ")} through Landing Unit ` +
                  `\`${session.landing_unit_id}\`. Human review and merge are required.`,
                draft: false,
              },
            },
          );
        }
        const expectedBase = session.landing_unit.base_ref.replace(/^origin\//, "");
        let projectedPullRequest = pullRequestProjection(pullRequest);
        for (
          let attempt = 0;
          !pullRequestMatches({
            contract,
            expectedBase,
            expectedHead: source.head,
            pullRequest: projectedPullRequest,
          }) && attempt < 3 && Number.isInteger(projectedPullRequest.number);
          attempt += 1
        ) {
          if (attempt > 0) await wait(250);
          pullRequest = await providerRequest(
            fetchImpl,
            credential,
            `/repos/${repository.full_name}/pulls/${projectedPullRequest.number}`,
          );
          projectedPullRequest = pullRequestProjection(pullRequest);
        }
        if (!pullRequestMatches({
          contract,
          expectedBase,
          expectedHead: source.head,
          pullRequest: projectedPullRequest,
        })) {
          fail(
            "agent_source_pull_request_binding_mismatch",
            "Pull request does not match the admitted Agent source identity and exact head.",
          );
        }
        const reviewerRequested = (pullRequest.requested_reviewers ?? []).some(
          (reviewer) => reviewer?.login === contract.identity.human_reviewer_id,
        );
        if (!reviewerRequested) {
          await providerRequest(
            fetchImpl,
            credential,
            `/repos/${repository.full_name}/pulls/${projectedPullRequest.number}/requested_reviewers`,
            { method: "POST", body: { reviewers: [contract.identity.human_reviewer_id] } },
          );
        }
        const body = {
          ...safeIdentityProjection(contract, session, credential),
          ...(credentialPurpose ?? {}),
          action: "publish-exact-source",
          outcome: "published-for-human-review",
          ...(session.session_id ? {
            session_id: session.session_id,
            owner_repo: session.owner_repo,
            remote_branch_created: pushReport.split("\n").some(line => {
              const [flag, refs] = line.split("\t");
              return flag === "*" && refs?.split(":")[1] === `refs/heads/${session.landing_unit.branch}`;
            }),
          } : {}),
          pushed_head: source.head,
          pull_request: projectedPullRequest,
          recorded_at: clock().toISOString(),
          secret_values_embedded: false,
        };
        return { ...body, receipt_digest: canonicalDigest(body), state: "published" };
      },
    );
  }

  function assertHumanMergeAuthority({ repoRoot }) {
    if (!enabled) return;
    const contract = currentContract();
    const login = command(
      execFileSyncImpl,
      "gh",
      ["api", "user", "--jq", ".login"],
      { cwd: repoRoot },
    );
    if (login !== contract.identity.human_reviewer_id) {
      fail(
        "agent_source_human_merge_authority_mismatch",
        "Source merge requires the admitted human reviewer identity.",
        { observed_login: login || null },
      );
    }
  }

  return {
    assertHumanMergeAuthority,
    sourceIntentBinding({ session }) {
      const contract = currentContract(session);
      if (!enabled) fail("agent_source_identity_inactive", "Agent source identity is not active.");
      assertSession(contract, session);
      // Metadata-only: obtaining an approved prospective intent must not depend
      // on reading an already-existing token, configuring Git or minting one.
      return { ...safeIdentityProjection(contract, session), rotate_before_expiry_seconds: contract.runtime.rotate_before_expiry_seconds };
    },
    reviewPolicy,
    inspect,
    inspectRepositoryAdmission,
    preflight,
    prepare,
    publish,
  };
}
