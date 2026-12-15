import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parseDocument } from "yaml";

import { canonicalDigest } from "./canonical-json.js";
import { beginRemoval, previousRemoval } from "./resource-retirement-attempt.js";
import { createAgentSourceIdentityAdapter, readLegacySourceRepository } from "./agent-source-identity.js";
import { createCanonicalSourceRepositoryReader } from "./source-repository-admission.js";
import { createConfiguredHostInstanceSourceReader } from "../instance-records/host-source-reader.js";
import { instanceSourceLocation, sourceWorktreeRelativePath } from "../instance-records/source-location.js";
import { createHostSourceGitReader } from "../instance-records/host-source-git.js";
import { captureSavedProjectSource } from "../project-runtime/saved-source.js";
import { HttpError } from "../errors.js";
import { deliveryEditorBase, readAcknowledgedProjectDraft } from "../source-authoring/operator-drafts.js";
import { applySourcePatch, MAX_PATCH_FILE_BYTES, readSourceTextRegion, sourcePatchBytes } from "../source-authoring/source-text-patch.js";
import { DELIVERY_SOURCE_REALIZATION_RECORD } from "./source-realization.js";
import {
  DELIVERY_ART_EVIDENCE_PROFILE_PATH,
  DeliveryArtEvidenceAcquisitionError,
  selectTrustedDeliveryArtEvidenceProfile,
} from "./review-evidence-acquisition.js";
import { deliveryArtWorktreeRelativePath } from "./work-session.js";

const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_REALIZATION_CONTEXT_BYTES = 256 * 1024;
const MAX_REALIZATION_FILE_BYTES = 64 * 1024;
const MAX_REALIZATION_FILES = 48;
const MAX_REALIZATION_TREE_PATHS = 5_000;

function contentDigest(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function normalizedRealizationPath(value) {
  const candidate = String(value ?? "").replaceAll("\\", "/");
  if (
    !candidate ||
    candidate.length > 240 ||
    candidate.startsWith("/") ||
    candidate.includes("\0") ||
    candidate.split("/").some((part) => !part || part === "." || part === "..") ||
    candidate.split("/").includes(".git")
  ) {
    throw new Error(`Source realization path is outside the bounded repository surface: ${value}.`);
  }
  const basename = candidate.split("/").at(-1).toLowerCase();
  if (
    basename === ".env" ||
    basename.startsWith(".env.") ||
    basename === "id_rsa" ||
    basename === "id_ed25519" ||
    /\.(?:pem|p12|pfx|key)$/i.test(basename)
  ) {
    throw new Error(`Source realization path is credential-sensitive: ${candidate}.`);
  }
  return candidate;
}

function command(execFileSyncImpl, args, cwd) {
  try {
    return String(execFileSyncImpl("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    }) ?? "").trim();
  } catch (error) {
    const detail = String(error?.stderr ?? error?.stdout ?? error?.message ?? "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`, { cause: error });
  }
}

function optionalCommand(execFileSyncImpl, args, cwd) {
  try {
    return {
      ok: true,
      output: command(execFileSyncImpl, args, cwd),
    };
  } catch (error) {
    return { error, ok: false, output: "" };
  }
}

function executableCommand(execFileSyncImpl, executable, args, cwd) {
  try {
    return String(execFileSyncImpl(executable, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    }) ?? "").trim();
  } catch (error) {
    const detail = String(error?.stderr ?? error?.stdout ?? error?.message ?? "").trim();
    throw new Error(`${executable} ${args.join(" ")} failed: ${detail}`);
  }
}

function branchName(baseRef) {
  return String(baseRef).replace(/^refs\/remotes\/origin\//, "").replace(/^origin\//, "");
}

function parseWorktrees(output) {
  const worktrees = [];
  let current = null;
  for (const line of String(output).split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) {
        worktrees.push(current);
      }
      current = { path: line.slice("worktree ".length), branch: null, head: null };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = true;
    }
  }
  if (current) {
    worktrees.push(current);
  }
  return worktrees;
}

export function createDeliveryArtWorkSessionSourceAdapter({
  agentSourceIdentity = null,
  changeDirectory = (target) => process.chdir(target),
  currentDirectory = () => process.cwd(),
  execFileSyncImpl = execFileSync,
  worktreeRelativePath = deliveryArtWorktreeRelativePath,
  sourceLocation = null,
  sourceGitReader = null,
  projectSnapshotRoot = null,
  projectWorkSessionStore = null,
  retirementRoot = null,
  workspaceRoot,
} = {}) {
  if (!workspaceRoot) {
    throw new Error("workspaceRoot is required");
  }
  const ownerLocations = new Map();

  function canonicalRepo(ownerRepo) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(ownerRepo))) {
      throw new Error(`Owner repository name is invalid: ${ownerRepo}.`);
    }
    const location = sourceLocation?.(ownerRepo);
    const repoRoot = location?.root ?? path.join(workspaceRoot, ownerRepo);
    if (!path.isAbsolute(repoRoot) || !repoRoot.startsWith(`${workspaceRoot}${path.sep}`)) throw new Error("Owner source must stay within its managed workspace.");
    if (!existsSync(repoRoot)) {
      throw new Error(`Owner repository ${ownerRepo} is not present at ${repoRoot}.`);
    }
    command(execFileSyncImpl, ["rev-parse", "--git-dir"], repoRoot);
    ownerLocations.set(repoRoot, { ownerRepo, location });
    return repoRoot;
  }

  function workspaceRelativePath(target) {
    const relative = path.relative(workspaceRoot, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Managed worktree must remain inside the workspace root.");
    }
    return relative.split(path.sep).join(path.posix.sep);
  }

  function expectedWorktreePath(session) {
    return path.join(workspaceRoot, sourceWorktreeRelativePath(worktreeRelativePath(session), sourceLocation?.(session.owner_repo)));
  }

  function localBranchHead(repoRoot, branch) {
    const ref = `refs/heads/${branch}`;
    try {
      command(execFileSyncImpl, ["show-ref", "--verify", "--quiet", ref], repoRoot);
    } catch (error) {
      if (error.cause?.status === 1 && !error.cause.signal && !String(error.cause.stderr ?? "").trim()) return null;
      throw error;
    }
    const head = command(execFileSyncImpl, ["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("Cannot verify the local branch head.");
    return head;
  }

  function remoteBranchHead(repoRoot, remote, branch) {
    const bound = ownerLocations.get(repoRoot);
    if (bound?.location) {
      if (remote !== "origin" || typeof sourceGitReader !== "function") throw new Error("Private source requires its exact authenticated read connection.");
      const head = sourceGitReader({ ownerRepo: bound.ownerRepo, action: "ref", branch }).remote_commit;
      if (head !== null && !/^[0-9a-f]{40}$/.test(head)) throw new Error("Cannot verify the private branch head.");
      return head;
    }
    const output = command(
      execFileSyncImpl,
      ["ls-remote", "--heads", remote, `refs/heads/${branch}`],
      repoRoot,
    );
    if (!output) {
      return null;
    }
    const [head, ref, extra] = output.split(/\s+/);
    if (extra || ref !== `refs/heads/${branch}` || !/^[0-9a-f]{40}$/.test(head)) throw new Error("Cannot verify the remote branch head.");
    return head;
  }

  async function readTechnicalPlanSource({ kind, ownerRepo, baseRef, revision, filePath, field }) {
    const repoRoot = canonicalRepo(ownerRepo);
    if (!realpathSync(repoRoot).startsWith(realpathSync(workspaceRoot) + path.sep)) {
      throw new Error("The admitted repository moved outside its managed source location.");
    }
    const location = ownerLocations.get(repoRoot)?.location;
    if (kind === "revision") {
      let branch = baseRef?.replace(/^(?:origin\/|refs\/heads\/)/, "");
      // The native read connection validates the admitted GitHub default
      // against main before it returns a branch head.
      if (!branch && location) branch = "main";
      let commit;
      if (branch || location) {
        if (!branch) throw new Error("Choose a branch for this repository.");
        command(execFileSyncImpl, ["check-ref-format", `refs/heads/${branch}`], repoRoot);
        if (location) commit = remoteBranchHead(repoRoot, "origin", branch);
        else {
          const { stdout } = await promisify(execFile)("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
            { cwd: repoRoot, timeout: 8_000, maxBuffer: 8192, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
          commit = stdout.trim().split(/\s+/)[0];
        }
      } else {
        const { stdout } = await promisify(execFile)("git", ["ls-remote", "--symref", "origin", "HEAD"],
          { cwd: repoRoot, timeout: 8_000, maxBuffer: 8192, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
        branch = stdout.match(/^ref: refs\/heads\/([^\t]+)\tHEAD$/m)?.[1];
        commit = stdout.match(/^([a-f0-9]{40})\tHEAD$/m)?.[1];
      }
      if (!branch || !/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("The branch has no verified commit.");
      if (revision !== undefined) {
        if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Select a valid exact commit.");
        if (revision !== commit) {
          command(execFileSyncImpl, ["--no-replace-objects", "merge-base", "--is-ancestor", revision, commit], repoRoot);
        }
        commit = revision;
      }
      return { repo: ownerRepo, base_ref: `origin/${branch}`, commit };
    }

    if (!["activation", "authorization"].includes(kind) || !/^[0-9a-f]{40}$/.test(revision ?? "") ||
        !/^[A-Za-z0-9._/-]{1,240}$/.test(filePath ?? "")) throw new Error("A pinned source file is required.");
    const file = normalizedRealizationPath(filePath);
    if (/(?:^|[./_-])(?:secrets?|credentials?|passwords?|tokens?|private[._-]?keys?)(?=[./_-]|$)/i.test(file)) {
      throw new Error("This file cannot be used for plan evidence.");
    }
    const branch = baseRef?.replace(/^(?:origin\/|refs\/heads\/)/, "");
    if (!branch) throw new Error("This evidence needs the pinned repository branch.");
    command(execFileSyncImpl, ["check-ref-format", `refs/heads/${branch}`], repoRoot);
    command(execFileSyncImpl, ["--no-replace-objects", "merge-base", "--is-ancestor", revision, `refs/remotes/origin/${branch}`], repoRoot);
    const remote = command(execFileSyncImpl, ["remote", "get-url", "origin"], repoRoot)
      .match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/)?.slice(1);
    if (location && remote?.join("/") !== location.authority?.provider_repository?.full_name) {
      throw new Error("The managed checkout does not match the admitted source.");
    }
    const object = `${revision}:${file}`;
    const tree = command(execFileSyncImpl, ["--no-replace-objects", "ls-tree", revision, "--", file], repoRoot);
    if (!/^100(?:644|755) blob [0-9a-f]+\t/.test(tree)) throw new Error("Evidence must point to a tracked regular file.");
    if (Number(command(execFileSyncImpl, ["--no-replace-objects", "cat-file", "-s", object], repoRoot)) > MAX_REALIZATION_FILE_BYTES) {
      throw new Error("This file exceeds the Technical Plan evidence limit.");
    }
    const bytes = execFileSyncImpl("git", ["--no-replace-objects", "cat-file", "blob", object], {
      cwd: repoRoot, maxBuffer: MAX_REALIZATION_FILE_BYTES, stdio: ["ignore", "pipe", "pipe"],
    });
    if (kind === "authorization") {
      const [account, name] = remote ?? [];
      if (![account, name].every(part => /^[A-Za-z0-9_.-]+$/.test(part ?? "") && ![".", ".."].includes(part))) {
        throw new Error("This source connection has no supported immutable document link.");
      }
      return { uri: `https://github.com/${account}/${name}/blob/${revision}/${file}`, digest: contentDigest(bytes) };
    }
    if (!/\.(?:json|ya?ml)$/i.test(file) || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,11}$/.test(field ?? "") ||
        /secret|credential|password|token|private.?key|__proto__|constructor|prototype/i.test(field)) {
      throw new Error("Use the name of a setting in a JSON or YAML configuration file.");
    }
    const content = String(bytes);
    const document = /\.json$/i.test(file) ? JSON.parse(content) : parseDocument(content, { strict: true });
    if (document.errors?.length) throw new Error("The configuration is not a single valid YAML document.");
    const parts = field.split(".");
    const value = /\.json$/i.test(file) ? parts.reduce((item, key) =>
      item && typeof item === "object" && Object.hasOwn(item, key) ? item[key] : undefined, document) : document.getIn(parts);
    if (typeof value !== "boolean" && !["source-ready", "owner-source-change-required"].includes(value)) {
      throw new Error("Select a boolean activation setting or a declared activation posture.");
    }
    return { repo: ownerRepo, revision, path: file, field, observed_value: value,
      observed_posture: value === true ? "source-ready" : value === false ? "owner-source-change-required" : value };
  }

  function fetchOrigin(repoRoot, branch) {
    const bound = ownerLocations.get(repoRoot);
    if (bound?.location) {
      if (typeof sourceGitReader !== "function") throw new Error("Private source requires its exact authenticated read connection.");
      return sourceGitReader({ ownerRepo: bound.ownerRepo, action: "fetch", branch });
    }
    command(execFileSyncImpl, ["fetch", "origin", branch], repoRoot);
  }

  function trackedResource({
    locator,
    ownershipProvenance,
    resourceId,
    resourceType,
  }) {
    const owned = ownershipProvenance === "session-created";
    return {
      resource_id: resourceId,
      resource_type: resourceType,
      ownership_provenance: ownershipProvenance,
      retention_class: owned
        ? "retire-on-terminal-close"
        : "policy-retained",
      outcome: "pending",
      locator,
      last_error: null,
    };
  }

  function resourceSnapshot({
    branchProvenance,
    head,
    remoteHead,
    remoteProvenance,
    session,
    target,
    worktreeProvenance,
  }) {
    const marker = session.session_id;
    return [
      trackedResource({
        resourceId: `resource:worktree:${session.owner_repo}`,
        resourceType: "git-worktree",
        ownershipProvenance: worktreeProvenance,
        locator: {
          kind: "worktree",
          repo: session.owner_repo,
          workspace_relative_path: workspaceRelativePath(target),
          expected_head_commit: head,
          ownership_marker: marker,
        },
      }),
      trackedResource({
        resourceId: `resource:local-branch:${session.owner_repo}`,
        resourceType: "git-local-branch",
        ownershipProvenance: branchProvenance,
        locator: {
          kind: "local-branch",
          repo: session.owner_repo,
          branch: session.landing_unit.branch,
          base_ref: session.landing_unit.base_ref,
          expected_head_commit: head,
          ownership_marker: marker,
        },
      }),
      trackedResource({
        resourceId: `resource:remote-branch:${session.owner_repo}`,
        resourceType: "git-remote-branch",
        ownershipProvenance: remoteProvenance,
        locator: {
          kind: "remote-branch",
          repo: session.owner_repo,
          remote: "origin",
          branch: session.landing_unit.branch,
          expected_head_commit: remoteHead ?? head,
          pull_request_ref: `pending:${session.session_id}`,
          ownership_marker: marker,
        },
      }),
    ];
  }

  async function resolveBase({ baseRef, ownerRepo }) {
    const repoRoot = canonicalRepo(ownerRepo);
    if (!baseRef || String(baseRef).startsWith("-")) {
      throw new Error("Landing Unit base_ref must be a valid Git revision.");
    }
    if (baseRef.startsWith("origin/")) {
      command(
        execFileSyncImpl,
        ["check-ref-format", "--branch", branchName(baseRef)],
        repoRoot,
      );
      fetchOrigin(repoRoot, branchName(baseRef));
    }
    return {
      commit: command(
        execFileSyncImpl,
        ["rev-parse", "--verify", `${baseRef}^{commit}`],
        repoRoot,
      ),
      repo_root: repoRoot,
    };
  }

  async function resolveWorktree(session) {
    const repoRoot = canonicalRepo(session.owner_repo);
    const worktrees = parseWorktrees(
      command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
    );
    return worktrees.find(
      (entry) => entry.branch === session.landing_unit.branch,
    )?.path ?? null;
  }

  async function ensureOwnedWorktree(session) {
    const repoRoot = canonicalRepo(session.owner_repo);
    command(
      execFileSyncImpl,
      ["check-ref-format", "--branch", session.landing_unit.branch],
      repoRoot,
    );
    const worktreesBefore = parseWorktrees(
      command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
    );
    const existing = worktreesBefore.find(
      (entry) => entry.branch === session.landing_unit.branch,
    );
    const target = existing?.path ?? expectedWorktreePath(session);
    const branchBefore = localBranchHead(repoRoot, session.landing_unit.branch);
    const remoteBefore = remoteBranchHead(
      repoRoot,
      "origin",
      session.landing_unit.branch,
    );
    let createdWorktree = false;
    let createdBranch = false;
    if (!existing) {
      if (!branchBefore && remoteBefore) {
        throw new Error(
          "Planned branch already exists on origin without a matching local branch.",
        );
      }
      const args = branchBefore
        ? ["worktree", "add", "--", target, session.landing_unit.branch]
        : [
            "worktree",
            "add",
            "-b",
            session.landing_unit.branch,
            "--",
            target,
            session.landing_unit.base_commit,
          ];
      command(execFileSyncImpl, args, repoRoot);
      createdWorktree = true;
      createdBranch = !branchBefore;
    }
    const head = command(execFileSyncImpl, ["rev-parse", "HEAD"], target);
    const worktreeProvenance = createdWorktree ? "session-created" : "ambiguous";
    const branchProvenance = createdBranch ? "session-created" : "pre-existing";
    // Only a successful push can prove that this session created a remote ref.
    const remoteProvenance = remoteBefore ? "pre-existing" : "ambiguous";
    return {
      path: target,
      resources: resourceSnapshot({
        branchProvenance,
        head,
        remoteHead: remoteBefore,
        remoteProvenance,
        session,
        target,
        worktreeProvenance,
      }),
    };
  }

  async function inspectResourceOwnership(session) {
    const repoRoot = canonicalRepo(session.owner_repo);
    const worktrees = parseWorktrees(
      command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
    );
    const existing = worktrees.find(
      (entry) => entry.branch === session.landing_unit.branch,
    );
    const target = existing?.path ?? expectedWorktreePath(session);
    const branchHead = localBranchHead(repoRoot, session.landing_unit.branch);
    const remoteHead = remoteBranchHead(
      repoRoot,
      "origin",
      session.landing_unit.branch,
    );
    const head = existing?.head ?? branchHead ?? remoteHead ?? session.landing_unit.base_commit;
    return {
      path: existing?.path ?? null,
      resources: resourceSnapshot({
        branchProvenance: branchHead ? "pre-existing" : "ambiguous",
        head,
        remoteHead,
        remoteProvenance: remoteHead ? "pre-existing" : "ambiguous",
        session,
        target,
        worktreeProvenance: "ambiguous",
      }),
    };
  }

  async function inspectPullRequest(session) {
    const repoRoot = canonicalRepo(session.owner_repo);
    const fields = "number,state,isDraft,url,headRefOid,baseRefName,mergeCommit,mergeStateStatus";
    const raw = executableCommand(
      execFileSyncImpl,
      "gh",
      [
        "pr",
        "list",
        "--head",
        session.landing_unit.branch,
        "--state",
        "all",
        "--limit",
        "1",
        "--json",
        fields,
      ],
      repoRoot,
    );
    const pullRequest = JSON.parse(raw || "[]")[0] ?? null;
    if (!pullRequest) {
      return { state: "missing" };
    }
    const state = String(pullRequest.state ?? "").toUpperCase();
    let review = {
      approved: false,
      required_reviewer_id: null,
      reviewed_head_commit: null,
      state: "unverified",
    };
    if (
      state === "OPEN" &&
      !pullRequest.isDraft &&
      Number.isInteger(pullRequest.number) &&
      typeof agentSourceIdentity?.reviewPolicy === "function"
    ) {
      const policy = agentSourceIdentity.reviewPolicy({ session });
      const author = executableCommand(
        execFileSyncImpl,
        "gh",
        [
          "api",
          `/repos/${policy.repository}/pulls/${pullRequest.number}`,
          "--jq",
          ".user.login",
        ],
        repoRoot,
      );
      const rawReviews = executableCommand(
        execFileSyncImpl,
        "gh",
        [
          "api",
          `/repos/${policy.repository}/pulls/${pullRequest.number}/reviews`,
          "--paginate",
          "--jq",
          ".[] | {commit_id, id, state, user: {login: .user.login}}",
        ],
        repoRoot,
      );
      const reviews = rawReviews
        .split("\n")
        .filter(Boolean)
        .map((entry) => JSON.parse(entry));
      const decisive = reviews
        .filter((entry) =>
          entry?.user?.login === policy.required_reviewer_id &&
          ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(
            String(entry?.state ?? "").toUpperCase(),
          ))
        .sort((left, right) => Number(left?.id ?? 0) - Number(right?.id ?? 0));
      const latest = decisive.at(-1) ?? null;
      const latestState = String(latest?.state ?? "").toUpperCase();
      const authorValid =
        author === policy.source_author_id &&
        author !== policy.required_reviewer_id;
      const exactHead = latest?.commit_id === pullRequest.headRefOid;
      review = {
        approved: authorValid && latestState === "APPROVED" && exactHead,
        required_reviewer_id: policy.required_reviewer_id,
        reviewed_head_commit: latest?.commit_id ?? null,
        state: !authorValid
          ? "source-author-invalid"
          : !latest
            ? "missing"
            : latestState === "APPROVED" && !exactHead
              ? "stale"
              : latestState.toLowerCase().replaceAll("_", "-"),
      };
    }
    return {
      base_ref: pullRequest.baseRefName ?? null,
      head_commit: pullRequest.headRefOid ?? null,
      merge_commit: pullRequest.mergeCommit?.oid ?? null,
      ...(state === "OPEN" && pullRequest.mergeStateStatus === "BEHIND" ? { base_update_required: true } : {}),
      review,
      state: state === "MERGED"
        ? "merged"
        : state === "CLOSED"
          ? "closed"
          : pullRequest.isDraft
            ? "draft"
            : "open",
      url: pullRequest.url ?? null,
    };
  }

  async function inspectPristineSession(session) {
    const repoRoot = canonicalRepo(session.owner_repo);
    const baseCommitAvailable = optionalCommand(
      execFileSyncImpl,
      ["cat-file", "-e", `${session.landing_unit.base_commit}^{commit}`],
      repoRoot,
    ).ok;
    const worktree = parseWorktrees(
      command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
    ).find((entry) => entry.branch === session.landing_unit.branch) ?? null;
    const localHead = localBranchHead(repoRoot, session.landing_unit.branch);
    const remoteHead = remoteBranchHead(
      repoRoot,
      "origin",
      session.landing_unit.branch,
    );
    const pullRequest = await inspectPullRequest(session);
    const changedFiles = worktree
      ? retirementStatus(worktree.path)
        .split("\n")
        .filter(Boolean)
        .map((line) => line.slice(3))
      : [];
    const reasons = [];
    if (worktree && path.resolve(worktree.path) !== expectedWorktreePath(session)) reasons.push("unexpected-worktree");
    if (!worktree && worktreePresent(expectedWorktreePath(session))) reasons.push("unlisted-worktree");
    if (changedFiles.length > 0) reasons.push("worktree-has-changes");
    if (worktree?.head && worktree.head !== session.landing_unit.base_commit) {
      reasons.push("worktree-head-advanced");
    }
    if (localHead && localHead !== session.landing_unit.base_commit) {
      reasons.push("local-branch-head-advanced");
    }
    if (remoteHead) reasons.push("remote-branch-exists");
    if (pullRequest.state !== "missing") reasons.push("pull-request-exists");
    return {
      base_commit_available: baseCommitAvailable,
      changed_files: changedFiles,
      local_branch_head: localHead,
      pristine: reasons.length === 0,
      pull_request: pullRequest,
      reasons,
      remote_branch_head: remoteHead,
      worktree_head: worktree?.head ?? null,
      worktree_present: Boolean(worktree),
    };
  }

  async function retirePristineSession({ resources = [], session }) {
    const proof = await inspectPristineSession(session);
    if (!proof.pristine) {
      const error = new Error(
        "Architecture reconstruction cannot retire a work session with source activity.",
      );
      error.code = "delivery_art_work_session_reconstruction_not_pristine";
      error.details = proof;
      throw error;
    }
    const repoRoot = canonicalRepo(session.owner_repo);
    const outcomes = [];
    const owned = (resourceType) => resources.find((resource) =>
      resource.resource_type === resourceType &&
      resource.ownership_provenance === "session-created" &&
      resource.retention_class === "retire-on-terminal-close" &&
      resource.locator?.repo === session.owner_repo &&
      !["removed", "retained"].includes(resource.outcome) &&
      resource.locator?.ownership_marker === session.session_id);
    const worktreeResource = owned("git-worktree");
    const branchResource = owned("git-local-branch");
    if (branchResource && (branchResource.locator.branch !== session.landing_unit.branch ||
        (proof.worktree_present && !worktreeResource))) {
      throw new Error("Cannot retire a pristine branch without exact worktree and branch ownership.");
    }
    if (worktreeResource) {
      if (proof.worktree_present) {
        const target = managedWorktree(
          session,
          worktreeResource.locator.workspace_relative_path,
        );
        if (currentInside(target)) {
          const error = new Error(
            "Architecture reconstruction cannot remove the active process worktree.",
          );
          error.code = "delivery_art_work_session_reconstruction_worktree_active";
          throw error;
        }
        beginRemoval(retirementRoot, session, worktreeResource);
        command(execFileSyncImpl, ["worktree", "remove", "--", target], repoRoot);
        outcomes.push({ resource_type: "git-worktree", outcome: "removed" });
      } else {
        outcomes.push({ resource_type: "git-worktree", outcome: "absent" });
      }
    } else {
      outcomes.push({ resource_type: "git-worktree", outcome: "retained" });
    }
    if (branchResource) {
      if (localBranchHead(repoRoot, session.landing_unit.branch)) {
        if (await resolveWorktree(session)) throw new Error("The local branch is still checked out.");
        beginRemoval(retirementRoot, session, branchResource);
        command(execFileSyncImpl, [
          "update-ref",
          "-d",
          `refs/heads/${session.landing_unit.branch}`,
          session.landing_unit.base_commit,
        ], repoRoot);
        outcomes.push({ resource_type: "git-local-branch", outcome: "removed" });
      } else {
        outcomes.push({ resource_type: "git-local-branch", outcome: "absent" });
      }
    } else {
      outcomes.push({ resource_type: "git-local-branch", outcome: "retained" });
    }
    outcomes.push({ resource_type: "git-remote-branch", outcome: "absent" });
    return { outcomes, proof };
  }

  async function mergePullRequest(session, expectedPullRequest) {
    const current = await inspectPullRequest(session);
    if (current.base_update_required) {
      const error = new Error("GitHub requires the pull request to include the current base branch before merging.");
      error.code = "delivery_art_work_session_merge_base_behind";
      error.statusCode = 409;
      throw error;
    }
    const expectedBase = branchName(session.landing_unit.base_ref);
    if (
      current.state !== "open" ||
      !current.url ||
      !current.head_commit ||
      current.review?.approved !== true ||
      current.base_ref !== expectedBase ||
      current.url !== expectedPullRequest?.url ||
      current.head_commit !== expectedPullRequest?.head_commit
    ) {
      const error = new Error(
        "The pull request changed after merge readiness was observed.",
      );
      error.code = "delivery_art_work_session_merge_binding_blocked";
      error.details = { current, expected: expectedPullRequest ?? null };
      throw error;
    }
    const repoRoot = canonicalRepo(session.owner_repo);
    agentSourceIdentity?.assertHumanMergeAuthority({ repoRoot, session });
    executableCommand(
      execFileSyncImpl,
      "gh",
      [
        "pr",
        "merge",
        current.url,
        "--squash",
        "--admin",
        "--match-head-commit",
        current.head_commit,
      ],
      repoRoot,
    );
    const merged = await inspectPullRequest(session);
    if (
      merged.state !== "merged" ||
      merged.url !== current.url ||
      merged.head_commit !== current.head_commit ||
      !merged.merge_commit
    ) {
      const error = new Error(
        "GitHub did not return exact merged pull-request evidence.",
      );
      error.code = "delivery_art_work_session_merge_outcome_unknown";
      error.details = { merged, expected: current };
      throw error;
    }
    return merged;
  }

  async function ensureWorktree(session) {
    return (await ensureOwnedWorktree(session)).path;
  }

  async function inspectAgentSource(session) {
    if (!agentSourceIdentity) return { state: "inactive" };
    return agentSourceIdentity.inspect({
      repoRoot: await resolveWorktree(session),
      session,
    });
  }

  async function inspectRepositoryAdmission(session) {
    if (!agentSourceIdentity) return { state: "inactive" };
    return agentSourceIdentity.inspectRepositoryAdmission({ session });
  }

  async function inspectSourceCredentialBinding(session) {
    if (typeof agentSourceIdentity?.sourceIntentBinding !== "function") {
      throw new Error("The admitted source identity metadata adapter is unavailable.");
    }
    return agentSourceIdentity.sourceIntentBinding({ session });
  }

  async function captureProjectRuntimeSource(session, selection, workItemId) {
    if (typeof projectSnapshotRoot !== "string" || !path.isAbsolute(projectSnapshotRoot) || !projectWorkSessionStore) {
      throw new HttpError(503, "project_source_volume_unavailable", "The private project snapshot volume is unavailable.");
    }
    const current = projectWorkSessionStore.readByAlias(workItemId);
    if (!current || canonicalDigest(current) !== canonicalDigest(session)) {
      throw new HttpError(409, "project_source_session_changed", "The source owner no longer reports this exact session.");
    }
    const artifact = projectWorkSessionStore.readArtifact(current, DELIVERY_SOURCE_REALIZATION_RECORD);
    const baseCommit = selection.source.kind === "saved-draft" ? deliveryEditorBase(current, artifact) : session.landing_unit.base_commit;
    const saved = selection.source.kind === "saved-draft" ? readAcknowledgedProjectDraft({
      session: current, source: selection.source,
      record: artifact, baseCommit,
      readArtifact: (bound, ref) => projectWorkSessionStore.readArtifact(bound, ref),
      error: (code, message, options) => new HttpError(options.statusCode, `project_source_${code}`, message),
    }) : null;
    if (selection?.source?.base_commit !== baseCommit ||
        selection.source.session_id !== session.session_id) {
      throw new HttpError(409, "project_source_session_mismatch", "The requested snapshot does not match the authorized source session and base.");
    }
    const admission = await inspectRepositoryAdmission(session);
    if (admission.state !== "ready" || admission.repository_id !== selection.scope?.repository_id) {
      throw new HttpError(409, "project_source_admission_changed", "Current source admission does not match this project's repository custody.");
    }
    return captureSavedProjectSource({
      repository: canonicalRepo(session.owner_repo),
      snapshotRoot: projectSnapshotRoot,
      scope: selection.scope, source: selection.source, saved,
      setup: selection.setup, commandId: selection.command_id, limits: selection.limits,
    });
  }

  async function inspectConfiguredPath(
    session,
    { conformanceCases = [], requiredEvidenceKinds = [] } = {},
  ) {
    const admission = await inspectRepositoryAdmission(session);
    if (admission.state === "blocked") {
      return {
        admission,
        base: {
          fetched_commit: null,
          ref: session.landing_unit.base_ref,
          remote_commit: null,
          state: "pending-admission",
        },
        branch: {
          local_commit: null,
          name: session.landing_unit.branch,
          remote_commit: null,
          state: "pending-admission",
          worktree_present: false,
        },
        identity: {
          reason_code: admission.reason_code,
          state: "blocked",
        },
        owner_repo: {
          changed_files: [],
          name: session.owner_repo,
          state: "pending-admission",
        },
        provider: { state: "pending-admission" },
        runtime: {
          credential_ref: null,
          profile_id: null,
          secret_values_embedded: false,
        },
      };
    }
    const repoRoot = canonicalRepo(session.owner_repo);
    if (
      !session.landing_unit.base_ref ||
      String(session.landing_unit.base_ref).startsWith("-")
    ) {
      throw new Error("Landing Unit base_ref must be a valid Git revision.");
    }
    command(
      execFileSyncImpl,
      ["check-ref-format", "--branch", session.landing_unit.branch],
      repoRoot,
    );
    const baseCommit = command(
      execFileSyncImpl,
      ["rev-parse", "--verify", `${session.landing_unit.base_ref}^{commit}`],
      repoRoot,
    );
    const remoteBaseCommit = session.landing_unit.base_ref.startsWith("origin/")
      ? remoteBranchHead(
          repoRoot,
          "origin",
          branchName(session.landing_unit.base_ref),
        )
      : null;
    const evidenceProfileRequired =
      conformanceCases.length > 0 || requiredEvidenceKinds.length > 0;
    let evidenceProfileSelection = null;
    if (
      evidenceProfileRequired &&
      (!remoteBaseCommit || remoteBaseCommit === baseCommit)
    ) {
      const history = optionalCommand(
        execFileSyncImpl,
        [
          "log",
          "--format=%H",
          "--max-count=50",
          baseCommit,
          "--",
          DELIVERY_ART_EVIDENCE_PROFILE_PATH,
        ],
        repoRoot,
      );
      const revisions = [
        baseCommit,
        ...(history.ok ? history.output.split("\n").filter(Boolean) : []),
      ];
      evidenceProfileSelection = selectTrustedDeliveryArtEvidenceProfile({
        conformanceCases,
        ownerRepo: session.owner_repo,
        readProfileText(revision) {
          const result = optionalCommand(
            execFileSyncImpl,
            ["show", `${revision}:${DELIVERY_ART_EVIDENCE_PROFILE_PATH}`],
            repoRoot,
          );
          return result.ok ? result.output : null;
        },
        requiredEvidenceKinds,
        sourceLanding: true,
        revisions,
      });
    }
    const worktree = parseWorktrees(
      command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
    ).find((entry) => entry.branch === session.landing_unit.branch) ?? null;
    const localBranchCommit = localBranchHead(repoRoot, session.landing_unit.branch);
    const remoteBranchCommit = remoteBranchHead(
      repoRoot,
      "origin",
      session.landing_unit.branch,
    );
    const changedFiles = command(
      execFileSyncImpl,
      ["status", "--porcelain", "--untracked-files=normal"],
      repoRoot,
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3));
    const identity = agentSourceIdentity
      ? await agentSourceIdentity.preflight({
          session: {
            ...session,
            landing_unit: {
              ...session.landing_unit,
              base_commit: baseCommit,
            },
          },
        })
      : {
          identity: { state: "inactive" },
          provider: { state: "inactive" },
          runtime: {
            credential_ref: null,
            profile_id: null,
            secret_values_embedded: false,
          },
        };
    return {
      admission,
      base: {
        fetched_commit: baseCommit,
        ref: session.landing_unit.base_ref,
        remote_commit: remoteBaseCommit,
        state: remoteBaseCommit && remoteBaseCommit !== baseCommit
          ? "stale"
          : "ready",
      },
      branch: {
        local_commit: localBranchCommit,
        name: session.landing_unit.branch,
        remote_commit: remoteBranchCommit,
        state: worktree || localBranchCommit || remoteBranchCommit
          ? "occupied"
          : "available",
        worktree_present: Boolean(worktree),
      },
      identity: identity.identity,
      owner_repo: {
        changed_files: changedFiles,
        name: session.owner_repo,
        state: changedFiles.length === 0 ? "clean" : "dirty",
      },
      provider: identity.provider,
      runtime: {
        ...identity.runtime,
        ...(evidenceProfileSelection
          ? {
              evidence_profile: {
                ...(evidenceProfileSelection.profile.application_verification ? { application_verification: structuredClone(evidenceProfileSelection.profile.application_verification) } : {}),
                profile_id: evidenceProfileSelection.profile.profile_id,
                profile_revision: evidenceProfileSelection.profile_revision,
                selection: evidenceProfileSelection.used_reviewed_ancestor
                  ? "reviewed-ancestor-repair"
                  : "base",
              },
            }
          : {}),
      },
    };
  }

  function realizationTarget(worktree, relativePath) {
    const normalized = normalizedRealizationPath(relativePath);
    const target = path.resolve(worktree, ...normalized.split("/"));
    if (!target.startsWith(`${path.resolve(worktree)}${path.sep}`)) {
      throw new Error("Source realization path escapes the managed worktree.");
    }
    let current = path.resolve(worktree);
    for (const segment of normalized.split("/").slice(0, -1)) {
      current = path.join(current, segment);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Source realization path traverses a symbolic link: ${normalized}.`);
      }
    }
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Source realization target is a symbolic link: ${normalized}.`);
    }
    return { normalized, target };
  }

  function readableRealizationFile(worktree, relativePath, { explicit = false, startLine } = {}) {
    const { normalized, target } = realizationTarget(worktree, relativePath);
    if (!existsSync(target)) return null;
    const stat = lstatSync(target);
    if (!stat.isFile()) return null;
    if (startLine !== undefined && stat.size > MAX_PATCH_FILE_BYTES || explicit && startLine === undefined && stat.size > MAX_REALIZATION_FILE_BYTES) {
      const error = new Error("The requested file exceeds the selected source edit limit.");
      error.code = stat.size > MAX_PATCH_FILE_BYTES
        ? "delivery_art_source_realization_patch_limit"
        : "delivery_art_source_realization_patch_required";
      throw error;
    }
    if (startLine === undefined && stat.size > MAX_REALIZATION_FILE_BYTES) return null;
    const content = readFileSync(target);
    if (startLine !== undefined) {
      const region = readSourceTextRegion(content, startLine);
      return { path: normalized, ...region, content_digest: contentDigest(region.content), size_bytes: Buffer.byteLength(region.content) };
    }
    if (content.includes(0)) return null;
    let text;
    try { text = strictSourceText(content); } catch { return null; }
    return {
      path: normalized,
      content: text,
      content_digest: contentDigest(text),
      size_bytes: content.length,
    };
  }

  async function captureRealizationContext(session, { requestedPaths = [], treeOnly = false, startLine } = {}) {
    if (!Array.isArray(requestedPaths) || requestedPaths.length > MAX_REALIZATION_FILES || typeof treeOnly !== "boolean" ||
        startLine !== undefined && (requestedPaths.length !== 1 || treeOnly || !Number.isSafeInteger(startLine) || startLine < 1 || startLine > MAX_PATCH_FILE_BYTES)) throw new Error("Use bounded source-file selectors.");
    const worktree = await resolveWorktree(session);
    if (!worktree) {
      const error = new Error("Prepare or reconstruct the managed worktree through authorized work continuation before capturing source context.");
      error.code = "delivery_art_source_realization_worktree_missing";
      throw error;
    }
    workspaceRelativePath(worktree);
    const headCommit = command(execFileSyncImpl, ["rev-parse", "HEAD"], worktree);
    const status = command(
      execFileSyncImpl,
      ["status", "--porcelain", "--untracked-files=normal"],
      worktree,
    );
    if (status || headCommit !== currentEditorBase(session)) {
      const error = new Error("Source realization requires a clean managed worktree.");
      error.code = status
        ? "delivery_art_source_realization_worktree_dirty"
        : "delivery_art_source_realization_source_drift";
      throw error;
    }
    const allPaths = command(
      execFileSyncImpl,
      ["ls-files", "-co", "--exclude-standard"],
      worktree,
    )
      .split("\n")
      .filter(Boolean)
      .flatMap(candidate => {
        try {
          return [normalizedRealizationPath(candidate)];
        } catch {
          // A discovered path may be excluded. Explicit selections still fail closed.
          return [];
        }
      })
      .sort();
    const explicit = [...new Set(requestedPaths.map(normalizedRealizationPath))];
    if (explicit.some(candidate => !allPaths.includes(candidate))) {
      const error = new Error("Requested source files are absent from the clean versioned source tree.");
      error.code = "delivery_art_source_realization_context_unavailable";
      throw error;
    }
    const preferred = explicit.length > 0
      ? explicit
      : allPaths.sort((left, right) => {
          const rank = (value) => {
            const basename = value.split("/").at(-1).toLowerCase();
            if (["agents.md", "readme.md", "package.json", "pyproject.toml", "go.mod", "cargo.toml"].includes(basename)) return 0;
            if (/^(?:src|app|lib|test|tests)\//.test(value)) return 1;
            return 2;
          };
          return rank(left) - rank(right) || left.localeCompare(right);
        });
    const files = [];
    let admittedBytes = 0;
    for (const candidate of treeOnly ? [] : preferred) {
      if (files.length >= MAX_REALIZATION_FILES) break;
      const file = readableRealizationFile(worktree, candidate, { explicit: explicit.length > 0, startLine });
      if (!file) continue;
      if (admittedBytes + file.size_bytes > MAX_REALIZATION_CONTEXT_BYTES) break;
      files.push(file);
      admittedBytes += file.size_bytes;
    }
    if (explicit.length > 0 && !treeOnly) {
      const admitted = new Set(files.map((file) => file.path));
      const missing = explicit.filter((entry) => !admitted.has(entry));
      if (missing.length > 0) {
        const error = new Error(`Requested source context is unavailable or unsafe: ${missing.join(", ")}.`);
        error.code = "delivery_art_source_realization_context_unavailable";
        throw error;
      }
    }
    const context = {
      schema_version: 1,
      session_id: session.session_id,
      owner_repo: session.owner_repo,
      landing_unit_id: session.landing_unit_id,
      head_commit: headCommit,
      clean: true,
      tree: {
        paths: allPaths.slice(0, MAX_REALIZATION_TREE_PATHS),
        total_path_count: allPaths.length,
        truncated: allPaths.length > MAX_REALIZATION_TREE_PATHS,
      },
      files,
      admitted_bytes: admittedBytes,
    };
    return { ...context, context_digest: contentDigest(JSON.stringify(context)) };
  }

  function currentEditorBase(session) {
    return deliveryEditorBase(session, projectWorkSessionStore?.readArtifact(session, DELIVERY_SOURCE_REALIZATION_RECORD));
  }

  function assertRealizationBinding(session, changeSet) {
    if (
      changeSet?.schema_version !== 1 ||
      changeSet?.session_id !== session.session_id ||
      changeSet?.base_commit !== currentEditorBase(session) ||
      typeof changeSet?.commit_message !== "string" ||
      changeSet.commit_message.length < 10 ||
      !Array.isArray(changeSet?.operations) ||
      changeSet.operations.length < 1 ||
      changeSet.operations.length > 64 ||
      new Set(changeSet.operations.map((entry) => entry?.path)).size !==
        changeSet.operations.length
    ) {
      const error = new Error("Source realization change set failed the executor binding.");
      error.code = "delivery_art_source_realization_change_set_invalid";
      throw error;
    }
  }

  function strictSourceText(bytes) {
    if (bytes.includes(0)) throw new Error("Source realization does not admit binary NUL bytes.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  function prepareRealizationOperations(worktree, changeSet) {
    const prepared = [];
    let totalBytes = 0;
    let workingBytes = 0;
    for (const operation of changeSet.operations ?? []) {
      if (!["create", "replace", "delete", "patch"].includes(operation?.action) ||
          operation.action !== "patch" && Object.hasOwn(operation, "patch")) {
        throw new Error("Source realization action is not allowlisted.");
      }
      const { normalized, target } = realizationTarget(worktree, operation.path);
      if (optionalCommand(execFileSyncImpl, ["check-ignore", "--no-index", "--", normalized], worktree).ok) {
        throw new Error(`Source realization cannot write an ignored source path: ${normalized}.`);
      }
      const exists = existsSync(target);
      const current = exists ? lstatSync(target) : null;
      if (exists && (!current.isFile() || current.isSymbolicLink())) {
        throw new Error(`Source realization target is not a regular file: ${normalized}.`);
      }
      const isPatch = operation.action === "patch";
      if (current && current.size > (isPatch ? MAX_PATCH_FILE_BYTES : MAX_REALIZATION_FILE_BYTES)) {
        throw new Error(`Source realization target exceeds the bounded text-file limit: ${normalized}.`);
      }
      workingBytes += current?.size ?? 0;
      if (workingBytes > 16 * 1024 * 1024) throw new Error("Edit fewer large files in a single source draft.");
      const currentBytes = exists ? readFileSync(target) : null;
      const currentContent = currentBytes === null ? null : strictSourceText(currentBytes);
      const currentDigest = currentContent === null ? null : contentDigest(currentContent);
      if (operation.action === "delete" && operation.content !== null || operation.action === "create" && operation.expected_digest !== null) {
        throw new Error("Source realization action/content/digest fields are inconsistent.");
      }
      if (operation.action === "create" && exists) {
        throw new Error(`Source realization create target already exists: ${normalized}.`);
      }
      if (operation.action !== "create" && !exists) {
        throw new Error(`Source realization target does not exist: ${normalized}.`);
      }
      if (operation.action !== "create" && currentDigest !== operation.expected_digest) {
        const error = new Error(`Source realization expected digest is stale: ${normalized}.`);
        error.code = "delivery_art_source_realization_source_drift";
        throw error;
      }
      const finalContent = isPatch ? applySourcePatch(currentBytes, operation) : operation.content;
      if (operation.action !== "delete") {
        if (typeof finalContent !== "string" || !finalContent.isWellFormed() || finalContent.includes("\0")) {
          throw new Error("Source realization requires well-formed UTF-8 text without binary NUL bytes.");
        }
        const size = Buffer.byteLength(finalContent, "utf8");
        totalBytes += isPatch ? sourcePatchBytes(operation) : size;
        workingBytes += size;
        if (size > (isPatch ? MAX_PATCH_FILE_BYTES : MAX_REALIZATION_FILE_BYTES) || totalBytes > 512 * 1024 ||
            workingBytes > 16 * 1024 * 1024) {
          throw new Error("Source realization change set exceeds the bounded content limit.");
        }
      }
      prepared.push({
        ...operation,
        content: finalContent,
        normalized,
        target,
        mode: current?.mode ?? 0o644,
        original_content: currentContent,
      });
    }
    return prepared;
  }

  async function validateSourceRealization(session, changeSet) {
    assertRealizationBinding(session, changeSet);
    const worktree = await resolveWorktree(session);
    const dirty = worktree && command(execFileSyncImpl, ["status", "--porcelain", "--untracked-files=normal"], worktree);
    if (!worktree || dirty || command(execFileSyncImpl, ["rev-parse", "HEAD"], worktree) !== changeSet.base_commit) {
      const error = new Error("Draft validation requires the existing clean exact-base managed worktree.");
      error.code = !worktree ? "delivery_art_source_realization_worktree_missing" :
        dirty ? "delivery_art_source_realization_worktree_dirty" : "delivery_art_source_realization_source_drift";
      throw error;
    }
    prepareRealizationOperations(worktree, changeSet);
    return { schema_version: 1, session_id: session.session_id, base_commit: changeSet.base_commit,
      change_set_digest: canonicalDigest(changeSet), valid: true };
  }

  async function applySourceRealization(session, changeSet) {
    assertRealizationBinding(session, changeSet);
    const worktree = await ensureWorktree(session);
    const headBefore = command(execFileSyncImpl, ["rev-parse", "HEAD"], worktree);
    const statusBefore = command(
      execFileSyncImpl,
      ["status", "--porcelain", "--untracked-files=normal"],
      worktree,
    );
    if (statusBefore) {
      const error = new Error("Source realization binding changed before apply.");
      error.code = "delivery_art_source_realization_source_drift";
      throw error;
    }
    const changeSetDigest = canonicalDigest(changeSet);
    const expectedPaths = changeSet.operations.map((operation) =>
      normalizedRealizationPath(operation.path)).sort();

    function committedReceipt(headCommit) {
      const author = command(
        execFileSyncImpl,
        ["show", "-s", "--format=%an <%ae>", headCommit],
        worktree,
      );
      const receipt = {
        schema_version: 1,
        receipt_id: `source-realization-receipt:${headCommit.slice(0, 24)}`,
        session_id: session.session_id,
        change_set_digest: changeSetDigest,
        base_commit: changeSet.base_commit,
        head_commit: headCommit,
        changed_files: expectedPaths,
        author,
        outcome: "committed",
        secret_values_embedded: false,
      };
      return { ...receipt, receipt_digest: canonicalDigest(receipt) };
    }

    if (headBefore !== changeSet.base_commit) {
      const parent = optionalCommand(execFileSyncImpl, ["rev-parse", "HEAD^"], worktree);
      const message = command(execFileSyncImpl, ["show", "-s", "--format=%B", "HEAD"], worktree);
      const changedPaths = command(
        execFileSyncImpl,
        ["diff", "--name-only", changeSet.base_commit, "HEAD"],
        worktree,
      ).split("\n").filter(Boolean).sort();
      const trailer = `OOS-Source-Realization-Digest: ${changeSetDigest}`;
      const exactCommit = parent.ok &&
        parent.output === changeSet.base_commit &&
        message.split("\n").includes(trailer) &&
        JSON.stringify(changedPaths) === JSON.stringify(expectedPaths) &&
        changeSet.operations.every((operation) => {
          const { target } = realizationTarget(worktree, operation.path);
          if (operation.action === "delete") return !existsSync(target);
          const expected = operation.action === "patch" ? applySourcePatch(execFileSyncImpl("git", [
            "--no-replace-objects", "cat-file", "blob", `${changeSet.base_commit}:${operation.path}`,
          ], { cwd: worktree, maxBuffer: MAX_PATCH_FILE_BYTES }), operation) : operation.content;
          return existsSync(target) &&
            lstatSync(target).isFile() &&
            contentDigest(readFileSync(target)) === contentDigest(expected);
        });
      if (exactCommit) return committedReceipt(headBefore);
      const error = new Error("Source realization binding changed before apply.");
      error.code = "delivery_art_source_realization_source_drift";
      throw error;
    }
    const prepared = prepareRealizationOperations(worktree, changeSet);
    await prepareAgentSource(session);
    let committed = false;
    try {
      for (const operation of prepared) {
        if (operation.action === "delete") {
          unlinkSync(operation.target);
          continue;
        }
        mkdirSync(path.dirname(operation.target), { recursive: true, mode: 0o755 });
        const temporary = `${operation.target}.source-realization-${process.pid}.tmp`;
        writeFileSync(temporary, operation.content, { encoding: "utf8", mode: operation.mode & 0o777 });
        chmodSync(temporary, operation.mode & 0o777);
        renameSync(temporary, operation.target);
      }
      command(execFileSyncImpl, ["diff", "--check"], worktree);
      command(execFileSyncImpl, ["add", "--all"], worktree);
      const staged = command(execFileSyncImpl, ["diff", "--cached", "--name-only"], worktree)
        .split("\n")
        .filter(Boolean)
        .sort();
      if (staged.length === 0) {
        const error = new Error("Source realization produced no source change.");
        error.code = "delivery_art_source_realization_empty_change";
        throw error;
      }
      if (JSON.stringify(staged) !== JSON.stringify(expectedPaths)) {
        const error = new Error("Source realization changed paths outside the accepted change set.");
        error.code = "delivery_art_source_realization_source_drift";
        throw error;
      }
      command(
        execFileSyncImpl,
        ["commit", "-m", changeSet.commit_message, "-m", `OOS-Source-Realization-Digest: ${changeSetDigest}`],
        worktree,
      );
      committed = true;
      return committedReceipt(command(execFileSyncImpl, ["rev-parse", "HEAD"], worktree));
    } catch (error) {
      if (!committed && command(execFileSyncImpl, ["rev-parse", "HEAD"], worktree) === headBefore) {
        for (const operation of prepared) {
          if (operation.original_content === null) {
            if (existsSync(operation.target)) unlinkSync(operation.target);
            continue;
          }
          mkdirSync(path.dirname(operation.target), { recursive: true, mode: 0o755 });
          writeFileSync(operation.target, operation.original_content, {
            encoding: "utf8",
            mode: operation.mode & 0o777,
          });
          chmodSync(operation.target, operation.mode & 0o777);
        }
        command(execFileSyncImpl, ["reset", "--quiet", "HEAD", "--", "."], worktree);
      }
      throw error;
    }
  }

  async function prepareAgentSource(session) {
    if (!agentSourceIdentity) return { state: "inactive" };
    return agentSourceIdentity.prepare({
      repoRoot: await ensureWorktree(session),
      session,
    });
  }

  async function publishAgentSource(session) {
    if (!agentSourceIdentity) {
      const error = new Error("Agent source identity is not active.");
      error.code = "agent_source_identity_inactive";
      throw error;
    }
    return agentSourceIdentity.publish({
      repoRoot: await ensureWorktree(session),
      session,
    });
  }

  function blocked(resource, message, locator = resource.locator) {
    return { ...resource, locator, outcome: "blocked", last_error: message };
  }

  function retained(resource) {
    return { ...resource, outcome: "retained", last_error: null };
  }

  function removed(resource, locator = resource.locator) {
    return { ...resource, locator, outcome: "removed", last_error: null };
  }

  function eligible(session, resource, locator) {
    const prior = previousRemoval(retirementRoot, session, resource);
    return prior ? blocked(resource, prior, locator)
      : { ...resource, locator, outcome: "eligible", last_error: null };
  }

  function managedWorktree(session, relativePath) {
    const target = path.resolve(workspaceRoot, relativePath);
    const expected = expectedWorktreePath(session);
    if (target !== expected || !target.startsWith(`${workspaceRoot}${path.sep}`)) {
      throw new Error("worktree path is outside the session allowlist");
    }
    return target;
  }

  function worktreePresent(target) {
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory() || realpathSync(target) !== path.join(realpathSync(workspaceRoot), workspaceRelativePath(target))) {
      throw new Error("Worktree path is not a regular managed directory.");
    }
    return true;
  }

  function retirementStatus(target) {
    if (!worktreePresent(target)) throw new Error("Registered worktree directory is missing.");
    return command(execFileSyncImpl, [
      "status", "--porcelain", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none",
    ], target);
  }

  function currentInside(target) {
    const current = path.resolve(currentDirectory());
    return current === target || current.startsWith(`${target}${path.sep}`);
  }

  async function prepareResourceRetirementExecution(session) {
    const target = expectedWorktreePath(session);
    if (!currentInside(target)) {
      return { relocated: false };
    }
    const coordinatorRoot = canonicalRepo("operator-orchestration-service");
    changeDirectory(coordinatorRoot);
    if (currentInside(target)) {
      throw new Error(
        "resource retirement coordinator could not leave the managed worktree",
      );
    }
    return { relocated: true };
  }

  function mergedIntoBase(repoRoot, commit, baseRef) {
    if (baseRef.startsWith("origin/")) {
      fetchOrigin(repoRoot, branchName(baseRef));
    }
    return optionalCommand(
      execFileSyncImpl,
      ["merge-base", "--is-ancestor", commit, baseRef],
      repoRoot,
    ).ok;
  }

  function squashMergePreservesBranchChange({
    head,
    pullRequest,
    repoRoot,
    session,
  }) {
    if (
      pullRequest?.state !== "merged" ||
      !pullRequest.merge_commit ||
      !pullRequest.url
    ) {
      return {
        ok: false,
        reason: "squash merge requires exact merged pull-request evidence",
      };
    }
    if (
      !mergedIntoBase(
        repoRoot,
        pullRequest.merge_commit,
        session.landing_unit.base_ref,
      )
    ) {
      return {
        ok: false,
        reason: "pull-request merge commit is not present in the recorded base",
      };
    }
    const ancestry = command(
      execFileSyncImpl,
      ["rev-list", "--parents", "-n", "1", pullRequest.merge_commit],
      repoRoot,
    ).split(/\s+/);
    if (ancestry.length !== 2) {
      return {
        ok: false,
        reason: "non-ancestry cleanup requires a single-parent squash merge commit",
      };
    }
    const reviewedBase = optionalCommand(
      execFileSyncImpl,
      ["merge-base", head, ancestry[1]],
      repoRoot,
    );
    if (!reviewedBase.ok || !/^[0-9a-f]{40}$/.test(reviewedBase.output)) {
      return {
        ok: false,
        reason: "reviewed branch and squash parent do not share a proven base",
      };
    }
    if (!optionalCommand(
      execFileSyncImpl,
      [
        "merge-base",
        "--is-ancestor",
        session.landing_unit.base_commit,
        reviewedBase.output,
      ],
      repoRoot,
    ).ok) {
      return {
        ok: false,
        reason: "reviewed branch base does not descend from the recorded session base",
      };
    }
    const diffArgs = [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-renames",
    ];
    const reviewedChange = command(
      execFileSyncImpl,
      [...diffArgs, reviewedBase.output, head, "--"],
      repoRoot,
    );
    const landedChange = command(
      execFileSyncImpl,
      [...diffArgs, ancestry[1], pullRequest.merge_commit, "--"],
      repoRoot,
    );
    if (reviewedChange !== landedChange) {
      return {
        ok: false,
        reason: "squash merge does not preserve the exact reviewed branch change",
      };
    }
    return { ok: true, reason: null };
  }

  function planGitResource({ pullRequest, resource, session }) {
    if (["removed", "retained"].includes(resource.outcome)) return resource;
    if (
      resource.ownership_provenance !== "session-created" ||
      resource.retention_class !== "retire-on-terminal-close"
    ) {
      return retained(resource);
    }
    if (resource.locator.ownership_marker !== session.session_id) {
      return blocked(resource, "ownership marker does not match the work session");
    }
    const { locator, resource_type: type } = resource;
    if (locator.repo !== session.owner_repo ||
        (type !== "git-worktree" && locator.branch !== session.landing_unit.branch) ||
        (type === "git-local-branch" && locator.base_ref !== session.landing_unit.base_ref) ||
        (type === "git-remote-branch" && locator.remote !== "origin")) {
      return blocked(resource, "resource location no longer matches the work session");
    }
    const repoRoot = canonicalRepo(resource.locator.repo);
    if (resource.resource_type === "git-worktree") {
      let target;
      try {
        target = managedWorktree(session, resource.locator.workspace_relative_path);
      } catch (error) {
        return blocked(resource, error.message);
      }
      const entry = parseWorktrees(
        command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
      ).find((worktree) => path.resolve(worktree.path) === target);
      const present = worktreePresent(target);
      if (!entry && !present) return removed(resource);
      if (!entry || !present) return blocked(resource, "Git and the filesystem disagree about this worktree");
      if (entry.locked) return blocked(resource, "worktree is locked");
      if (entry.branch !== session.landing_unit.branch) {
        return blocked(resource, "worktree branch no longer matches the session");
      }
      if (currentInside(target)) {
        return blocked(resource, "worktree is active for the current process");
      }
      const dirty = retirementStatus(target);
      if (dirty) {
        return blocked(resource, "worktree contains uncommitted changes or ignored files");
      }
      const head = command(execFileSyncImpl, ["rev-parse", "HEAD"], target);
      if (entry.head !== head || (pullRequest?.head_commit && pullRequest.head_commit !== head)) {
        return blocked(resource, "worktree head does not match the merged pull request");
      }
      return eligible(session, resource, {
        ...resource.locator,
        expected_head_commit: head,
      });
    }
    if (resource.resource_type === "git-local-branch") {
      const head = localBranchHead(repoRoot, resource.locator.branch);
      if (!head) {
        return removed(resource);
      }
      const locator = {
        ...resource.locator,
        expected_head_commit: pullRequest?.head_commit ?? head,
      };
      const foreignWorktree = parseWorktrees(
        command(execFileSyncImpl, ["worktree", "list", "--porcelain"], repoRoot),
      ).find((worktree) =>
        worktree.branch === resource.locator.branch &&
        path.resolve(worktree.path) !== expectedWorktreePath(session));
      if (foreignWorktree) {
        return blocked(
          resource,
          "local branch is attached to another worktree",
          locator,
        );
      }
      if (pullRequest?.head_commit && pullRequest.head_commit !== head) {
        return blocked(
          resource,
          "local branch head does not match the merged pull request",
          locator,
        );
      }
      if (!mergedIntoBase(repoRoot, head, resource.locator.base_ref)) {
        const squashProof = squashMergePreservesBranchChange({
          head,
          pullRequest,
          repoRoot,
          session,
        });
        if (!squashProof.ok) {
          return blocked(resource, squashProof.reason, locator);
        }
      }
      return eligible(session, resource, locator);
    }
    if (resource.resource_type === "git-remote-branch") {
      if (pullRequest?.state !== "merged" || !pullRequest.url || !pullRequest.head_commit) {
        return blocked(resource, "remote branch requires exact merged pull-request evidence");
      }
      const head = remoteBranchHead(
        repoRoot,
        resource.locator.remote,
        resource.locator.branch,
      );
      const locator = {
        ...resource.locator,
        expected_head_commit: pullRequest.head_commit,
        pull_request_ref: pullRequest.url,
      };
      if (!head) {
        return removed(resource, locator);
      }
      if (resource.locator.pull_request_ref !== pullRequest.url) {
        return blocked(resource, "remote branch creation is unconfirmed for this pull request");
      }
      if (head !== pullRequest.head_commit) {
        return blocked(
          resource,
          "remote branch head does not match the merged pull request",
          locator,
        );
      }
      return eligible(session, resource, locator);
    }
    return blocked(resource, `unsupported Git resource type: ${resource.resource_type}`);
  }

  async function planResourceRetirement({ manifest, pullRequest, session }) {
    return manifest.resources.map((resource) => {
      if (resource.resource_type === "managed-session-state") {
        return resource;
      }
      try {
        return planGitResource({ pullRequest, resource, session });
      } catch (error) {
        return blocked(resource, `resource inspection failed: ${error.message}`);
      }
    });
  }

  async function retireResource({ pullRequest, resource, session }) {
    if (["removed", "retained"].includes(resource.outcome)) return;
    const planned = planGitResource({ pullRequest, resource, session });
    if (planned.outcome === "removed") {
      return;
    }
    if (planned.outcome !== "eligible") {
      throw new Error(planned.last_error ?? "resource is not eligible for retirement");
    }
    const repoRoot = canonicalRepo(planned.locator.repo);
    if (planned.resource_type === "git-worktree") {
      const target = managedWorktree(
        session,
        planned.locator.workspace_relative_path,
      );
      beginRemoval(retirementRoot, session, planned);
      command(execFileSyncImpl, ["worktree", "remove", "--", target], repoRoot);
      return;
    }
    if (planned.resource_type === "git-local-branch") {
      if (await resolveWorktree(session)) throw new Error("The local branch is still checked out.");
      beginRemoval(retirementRoot, session, planned);
      command(
        execFileSyncImpl,
        [
          "update-ref",
          "-d",
          `refs/heads/${planned.locator.branch}`,
          planned.locator.expected_head_commit,
        ],
        repoRoot,
      );
      return;
    }
    if (planned.resource_type === "git-remote-branch") {
      beginRemoval(retirementRoot, session, planned);
      command(
        execFileSyncImpl,
        [
          "push",
          `--force-with-lease=refs/heads/${planned.locator.branch}:${planned.locator.expected_head_commit}`,
          planned.locator.remote,
          "--delete",
          planned.locator.branch,
        ],
        repoRoot,
      );
      return;
    }
    throw new Error(`unsupported Git resource type: ${planned.resource_type}`);
  }

  async function readArtifact(location) {
    if (!location?.repo || !location?.relative_path) {
      throw new Error("Architecture artifact location requires repo and relative_path.");
    }
    const repoRoot = canonicalRepo(location.repo);
    const artifactPath = path.resolve(repoRoot, location.relative_path);
    if (!artifactPath.startsWith(`${repoRoot}${path.sep}`)) {
      throw new Error("Architecture artifact location escapes its repository.");
    }
    const realRepoRoot = realpathSync(repoRoot);
    const realArtifactPath = realpathSync(artifactPath);
    if (!realArtifactPath.startsWith(`${realRepoRoot}${path.sep}`)) {
      throw new Error("Architecture artifact resolves outside its repository.");
    }
    return JSON.parse(readFileSync(realArtifactPath, "utf8"));
  }

  return {
    applySourceRealization,
    validateSourceRealization,
    captureRealizationContext,
    ensureOwnedWorktree,
    ensureWorktree,
    inspectConfiguredPath,
    inspectRepositoryAdmission,
    captureProjectRuntimeSource,
    inspectSourceCredentialBinding,
    inspectResourceOwnership,
    inspectPullRequest,
    inspectAgentSource,
    inspectPristineSession,
    mergePullRequest,
    planResourceRetirement,
    prepareResourceRetirementExecution,
    prepareAgentSource,
    publishAgentSource,
    readArtifact,
    readTechnicalPlanSource,
    resolveBase,
    resolveWorktree,
    retirePristineSession,
    retireResource,
  };
}


export function createConfiguredAgentSourceIdentityAdapter({
  env = process.env,
  credentialPurpose = null,
  bootstrapBoundary = null,
} = {}) {
  const enabled = ["1", "true", "yes", "on"].includes(
    String(env.OOS_AGENT_SOURCE_IDENTITY_ENABLED ?? "").trim().toLowerCase(),
  );
  return createAgentSourceIdentityAdapter({
    enabled,
    credentialPurpose,
    bootstrapBoundary,
    credentialRoot: resolveAgentSourceCredentialRoot(env),
    ...(enabled && !bootstrapBoundary && env.OOS_RECORD_AUTHORITY_FRESHNESS_REQUIRED === "true"
      ? { repositoryReader: createCanonicalSourceRepositoryReader({
        authorityRoot: env.OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT?.trim(),
        python: env.OOS_WORKSPACE_INVENTORY_PYTHON?.trim() || "python3",
        instanceReader: createConfiguredHostInstanceSourceReader({ env }),
      }) }
      : {}),
    ...(env.OOS_AGENT_SOURCE_IDENTITY_CONTRACT_PATH?.trim()
      ? { contractPath: env.OOS_AGENT_SOURCE_IDENTITY_CONTRACT_PATH.trim() }
      : {}),
  });
}

// Location is a projection of the same current source admission reader used by
// identity checks; it does not grant source effects or export registration.
export function createConfiguredSourceLocationResolver({ workspaceRoot, env = process.env, repositoryReader = null }) {
  const instanceReader = createConfiguredHostInstanceSourceReader({ env });
  if (instanceReader === null) return null;
  const read = repositoryReader ?? createCanonicalSourceRepositoryReader({
    authorityRoot: env.OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT?.trim(),
    python: env.OOS_WORKSPACE_INVENTORY_PYTHON?.trim() || "python3",
    instanceReader,
  });
  const contractPath = env.OOS_AGENT_SOURCE_IDENTITY_CONTRACT_PATH?.trim() || undefined;
  return ownerRepo => {
    const legacyRepository = readLegacySourceRepository(ownerRepo, contractPath);
    const current = read({ ownerRepo, legacyRepository });
    return current.source_authority ? { ...instanceSourceLocation(workspaceRoot, current.source_authority), authority: current.source_authority } : null;
  };
}

export function createConfiguredSourceGitReader({ workspaceRoot, sourceLocation, env = process.env }) {
  if (sourceLocation === null) return null;
  const git = createHostSourceGitReader({ workspaceRoot, env });
  return ({ ownerRepo, action, branch }) => {
    const current = sourceLocation(ownerRepo);
    if (!current?.authority) throw new Error("The private source registration changed its storage authority.");
    return git({ authority: current.authority, action, branch });
  };
}

export function resolveAgentSourceCredentialRoot(env = process.env) {
  const configured = env.OOS_AGENT_SOURCE_IDENTITY_ROOT?.trim();
  if (configured) return configured;
  const runtimeRoot = env.XDG_RUNTIME_DIR?.trim();
  return runtimeRoot
    ? path.join(runtimeRoot, "platform-engineering", "agent-source-identity")
    : null;
}
