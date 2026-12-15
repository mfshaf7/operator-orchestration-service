import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";

import { instanceSourceWorktreePrefix, sourceWorktreeRelativePath } from "../instance-records/source-location.js";
import { canonicalDigest } from "./canonical-json.js";
import { beginRemoval, previousRemoval } from "./resource-retirement-attempt.js";
import { deliveryArtWorktreeRelativePath } from "./work-session.js";
import { syncPrivateDirectory, writePrivateJson } from "../persistence/private-file-transactions.js";

const INDEX = Object.freeze({ aliases: {}, schema_version: 1 });
const FORBIDDEN_KEY = /(credential|password|secret|token)/i;
const SAFE_REFERENCE_KEY = /(?:credential|password|secret|token)_ref$/i;
const LOCK_INITIALIZATION_GRACE_MS = 5_000;
const LOCK_STALE_MS = 10_000;
const LOCK_UPDATE_MS = 2_000;
const SOURCE_INTENT_BINDING = "artifacts/source-intent.json";
const PRIVATE_SOURCE_ARTIFACT = /^(?:source-realization|draft-(?:ack|history)-[a-f0-9]{64}|artifacts\/source-intent)\.json$/;

export function isForbiddenCoordinationField(key, value) {
  if (!FORBIDDEN_KEY.test(key)) return false;
  if (SAFE_REFERENCE_KEY.test(key)) {
    return value !== null && !(typeof value === "string" && value.trim());
  }
  if (key === "secret_values_embedded" && value === false) {
    return false;
  }
  return true;
}

export class DeliveryArtWorkSessionStoreError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "DeliveryArtWorkSessionStoreError";
    this.code = code;
    this.details = details;
  }
}

function atomicWrite(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporaryPath, filePath);
  } finally {
    if (existsSync(temporaryPath)) {
      unlinkSync(temporaryPath);
    }
  }
}

function readJson(filePath, { missing = null } = {}) {
  if (!existsSync(filePath)) {
    return missing;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return missing;
    throw new DeliveryArtWorkSessionStoreError(
      "delivery_art_work_session_state_corrupt",
      `Delivery ART work-session state is not valid JSON: ${filePath}`,
      { cause: error.message },
    );
  }
}

function persistPrivate(filePath, value) {
  const directory = path.dirname(filePath);
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  writePrivateJson(filePath, value);
  if (created) {
    for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
      syncPrivateDirectory(parent);
      if (parent === path.dirname(created)) break;
    }
  }
}

function storageName(value) {
  return encodeURIComponent(String(value));
}

function assertCoordinationOnly(value, location = "session") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertCoordinationOnly(entry, `${location}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") {
    if (
      typeof value === "string" &&
      (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value))
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_absolute_path_forbidden",
        `${location} must not persist an absolute path.`,
      );
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (isForbiddenCoordinationField(key, entry)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_secret_field_forbidden",
        `${location}.${key} is not allowed in reconstructable coordination state.`,
      );
    }
    if (
      typeof entry === "string" &&
      /_ref$/i.test(key) &&
      entry.startsWith("/v1/")
    ) {
      continue;
    }
    assertCoordinationOnly(entry, `${location}.${key}`);
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function processStartMarker(pid) {
  try {
    const processStat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = processStat.lastIndexOf(")");
    if (commandEnd < 0) return null;
    const fieldsAfterCommand = processStat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
    const startTime = fieldsAfterCommand[19];
    return startTime ? `${pid}:${startTime}` : null;
  } catch {
    return null;
  }
}

function lockOwnerAlive(lock) {
  if (!processAlive(lock?.pid)) return false;
  if (typeof lock?.process_start_marker !== "string") return true;
  return processStartMarker(lock.pid) === lock.process_start_marker;
}

function retireLegacyLock(lockPath, alias) {
  let lockStat;
  try {
    lockStat = statSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!lockStat.isFile()) return;

  let lock;
  let malformed = false;
  try {
    lock = readJson(lockPath, { missing: null });
  } catch (error) {
    if (error?.code !== "delivery_art_work_session_state_corrupt") {
      throw error;
    }
    const lockAgeMs = Math.max(0, Date.now() - lockStat.mtimeMs);
    if (lockAgeMs < LOCK_INITIALIZATION_GRACE_MS) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_locked",
        `Another work-session operation may still be initializing for ${alias}.`,
        { lock_age_ms: lockAgeMs, state: "initializing" },
      );
    }
    malformed = true;
  }
  if (!malformed && lockOwnerAlive(lock)) {
    throw new DeliveryArtWorkSessionStoreError(
      "delivery_art_work_session_locked",
      `Another work-session operation is active for ${alias}.`,
      lock,
    );
  }
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (!["ENOENT", "EISDIR", "EPERM"].includes(error?.code)) {
      throw error;
    }
  }
}

export function deliveryArtWorkStateRoot(env = process.env) {
  if (env.OOS_ART_WORK_STATE_ROOT) {
    return path.resolve(env.OOS_ART_WORK_STATE_ROOT);
  }
  const stateHome = env.XDG_STATE_HOME
    ? path.resolve(env.XDG_STATE_HOME)
    : path.join(env.HOME ? path.resolve(env.HOME) : homedir(), ".local", "state");
  return path.join(
    stateHome,
    "operator-orchestration-service",
    "delivery-art",
    "work",
  );
}

export function createDeliveryArtWorkSessionStore({
  root = deliveryArtWorkStateRoot(),
  instanceId = null,
  validateArchitectureSupersessionReceipt,
  validateCleanupReceipt,
  validateDecision,
  validateRecoveryReceipt,
  validateResourceManifest,
  validateSession,
} = {}) {
  if (
    typeof validateArchitectureSupersessionReceipt !== "function" ||
    typeof validateCleanupReceipt !== "function" ||
    typeof validateDecision !== "function" ||
    typeof validateRecoveryReceipt !== "function" ||
    typeof validateResourceManifest !== "function" ||
    typeof validateSession !== "function"
  ) {
    throw new Error(
      "validateArchitectureSupersessionReceipt, validateCleanupReceipt, validateDecision, validateRecoveryReceipt, validateResourceManifest, and validateSession are required",
    );
  }
  const instanceSource = instanceId ? { worktreePrefix: instanceSourceWorktreePrefix(instanceId) } : null;
  const indexPath = path.join(root, "index.json");
  const cleanupIndexPath = path.join(root, "cleanup-receipts", "index.json");
  const pendingLocks = new Set();

  function sessionDirectory(sessionId) {
    return path.join(root, "sessions", storageName(sessionId));
  }

  function sessionPath(sessionId) {
    return path.join(sessionDirectory(sessionId), "session.json");
  }

  function preparedSessionPath(sessionId) {
    return path.join(sessionDirectory(sessionId), "prepared-session.json");
  }

  function decisionPath(workItemId) {
    return path.join(root, "decisions", `${storageName(workItemId)}.json`);
  }

  function commandRecordPath(commandId) {
    return path.join(root, "command-records", `${storageName(commandId)}.json`);
  }

  function lifecycleContextLedgerPath(sessionId) {
    return path.join(root, "lifecycle-context", `${storageName(sessionId)}.json`);
  }

  function cleanupReceiptPath(sessionId) {
    return path.join(
      root,
      "cleanup-receipts",
      `${storageName(sessionId)}.json`,
    );
  }

  function cleanupManifestPath(sessionId) {
    return path.join(
      root,
      "cleanup-receipts",
      "manifests",
      `${storageName(sessionId)}.json`,
    );
  }

  function architectureSupersessionReceiptPath(receiptId) {
    return path.join(
      root,
      "architecture-supersession-receipts",
      `${storageName(receiptId)}.json`,
    );
  }

  function recoveryReceiptPath(sessionId) {
    return path.join(root, "recovery-receipts", `${storageName(sessionId)}.json`);
  }

  function recoveredSessionDirectory(sessionId) {
    return path.join(root, "recovered-sessions", storageName(sessionId));
  }

  function readRecoveredSessionBySessionId(sessionId) {
    return readSessionFile(path.join(
      recoveredSessionDirectory(sessionId),
      "session.json",
    ));
  }

  function listRecoveredSessions() {
    const recoveredRoot = path.join(root, "recovered-sessions");
    if (!existsSync(recoveredRoot)) {
      return [];
    }
    return readdirSync(recoveredRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => readSessionFile(path.join(
        recoveredRoot,
        entry.name,
        "session.json",
      )))
      .filter(Boolean)
      .sort((left, right) => left.session_id.localeCompare(right.session_id));
  }

  function artifactPath(session, relativeFile) {
    const rootPath = sessionDirectory(session.session_id);
    const resolved = path.resolve(rootPath, relativeFile);
    if (resolved !== rootPath && !resolved.startsWith(`${rootPath}${path.sep}`)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_artifact_path_invalid",
        "Work-session artifact path escapes its session directory.",
      );
    }
    return resolved;
  }

  function privateSourcePath(session, relativeFile) {
    return path.join(root, "private-source", storageName(session.session_id), relativeFile);
  }

  function retainLegacySource(session) {
    const directory = sessionDirectory(session.session_id);
    for (const name of readdirSync(directory).filter(name => PRIVATE_SOURCE_ARTIFACT.test(name))) {
      const target = privateSourcePath(session, name);
      const source = readJson(artifactPath(session, name));
      if (canonicalDigest(readJson(target)) !== canonicalDigest(source)) persistPrivate(target, source);
    }
  }

  function replacementPath(sessionId) {
    return path.join(root, "session-replacements", `${storageName(sessionId)}.json`);
  }

  function readReplacement(sessionId) {
    return readJson(replacementPath(sessionId));
  }

  function predecessorPath(sessionId) {
    return path.join(root, "session-replacement-predecessors", `${storageName(sessionId)}.json`);
  }

  function readIndex() {
    const index = readJson(indexPath, { missing: structuredClone(INDEX) });
    if (
      index?.schema_version !== 1 ||
      !index.aliases ||
      typeof index.aliases !== "object" ||
      Array.isArray(index.aliases)
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_index_corrupt",
        "Delivery ART work-session index is invalid.",
      );
    }
    for (const [alias, sessionIds] of Object.entries(index.aliases)) {
      if (
        !Array.isArray(sessionIds) ||
        sessionIds.some((sessionId) => typeof sessionId !== "string" || !sessionId)
      ) {
        throw new DeliveryArtWorkSessionStoreError(
          "delivery_art_work_session_index_corrupt",
          `Delivery ART work-session index entry is invalid for ${alias}.`,
        );
      }
    }
    return index;
  }

  function readCleanupIndex() {
    const index = readJson(cleanupIndexPath, { missing: structuredClone(INDEX) });
    if (
      index?.schema_version !== 1 ||
      !index.aliases ||
      typeof index.aliases !== "object" ||
      Array.isArray(index.aliases)
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_index_corrupt",
        "Delivery ART cleanup-receipt index is invalid.",
      );
    }
    for (const [alias, sessionIds] of Object.entries(index.aliases)) {
      if (
        !Array.isArray(sessionIds) ||
        sessionIds.some((sessionId) => typeof sessionId !== "string" || !sessionId)
      ) {
        throw new DeliveryArtWorkSessionStoreError(
          "delivery_art_work_session_cleanup_index_corrupt",
          `Delivery ART cleanup-receipt index entry is invalid for ${alias}.`,
        );
      }
    }
    return index;
  }

  function indexedSessionIds(index, alias) {
    return Object.hasOwn(index.aliases, alias) ? index.aliases[alias] : [];
  }

  function readSessionFile(filePath) {
    const persisted = readJson(filePath);
    if (!persisted) {
      return null;
    }
    let session = persisted;
    if (
      session.schema_version === 1 &&
      session.artifacts &&
      typeof session.artifacts === "object" &&
      !Object.hasOwn(session.artifacts, "resource_manifest_file")
    ) {
      session = {
        ...session,
        artifacts: {
          ...session.artifacts,
          resource_manifest_file: "resource-manifest.json",
        },
      };
    }
    if (
      session.schema_version === 1 &&
      !Object.hasOwn(session, "caller_id") &&
      typeof session.operator?.id === "string"
    ) {
      session = { ...session, caller_id: session.operator.id };
    }
    const validation = validateSession(session);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_state_invalid",
        "Delivery ART work-session state failed its contract.",
        validation,
      );
    }
    assertCoordinationOnly(session);
    return session;
  }

  function readBySessionId(sessionId, replacementFor = readReplacement) {
    if (replacementFor(sessionId)?.state === "activated") return null;
    const predecessor = readJson(predecessorPath(sessionId));
    if (predecessor) {
      const transition = replacementFor(predecessor.session_id);
      if (transition?.state !== "activated" || transition.replacement.session_id !== sessionId) return null;
    }
    return readSessionFile(sessionPath(sessionId)) ?? (predecessor ? readSessionFile(preparedSessionPath(sessionId)) : null);
  }

  function listSessions(replacementFor = readReplacement, onUnavailable) {
    const sessionsRoot = path.join(root, "sessions");
    if (!existsSync(sessionsRoot)) {
      return [];
    }
    return readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let sessionId;
        try {
          sessionId = decodeURIComponent(entry.name);
          return readBySessionId(sessionId, replacementFor);
        } catch (error) {
          const damaged = ["delivery_art_work_session_state_corrupt", "delivery_art_work_session_state_invalid",
            "delivery_art_work_session_absolute_path_forbidden", "delivery_art_work_session_secret_field_forbidden"].includes(error.code);
          if (!onUnavailable || (!damaged && !(error instanceof URIError))) throw error;
          onUnavailable(/^work-session:(delivery-[1-9][0-9]*):/.exec(sessionId ?? "")?.[1] ?? null);
          return null;
        }
      })
      .filter(Boolean)
      .sort((left, right) => left.session_id.localeCompare(right.session_id));
  }

  function readByAlias(alias) {
    const indexed = indexedSessionIds(readIndex(), alias);
    const observedReplacements = new Map();
    const replacementFor = sessionId => {
      if (!observedReplacements.has(sessionId)) observedReplacements.set(sessionId, readReplacement(sessionId));
      return observedReplacements.get(sessionId);
    };
    let matches = listSessions(replacementFor).filter(session => session.aliases.includes(alias));
    // A concurrent reader may see the predecessor just as its inactive
    // directory is retired. Recheck visibility against a fresh marker view.
    if (!matches.length && indexed.length && observedReplacements.size) {
      observedReplacements.clear();
      matches = listSessions(replacementFor).filter(session => session.aliases.includes(alias));
    }
    if (matches.length > 1) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_alias_ambiguous",
        `Alias ${alias} resolves to more than one active work session.`,
        { session_ids: matches.map(session => session.session_id) },
      );
    }
    return matches[0] ?? null;
  }

  function assertSession(session) {
    const validation = validateSession(session);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_state_invalid",
        "Delivery ART work-session state failed its contract.",
        validation,
      );
    }
    assertCoordinationOnly(session);
  }

  function indexSession(session) {
    const index = readIndex();
    for (const alias of session.aliases) {
      const existing = indexedSessionIds(index, alias);
      index.aliases[alias] = [...new Set([...existing, session.session_id])].sort();
    }
    persistPrivate(indexPath, index);
  }

  function writeSession(session) {
    assertSession(session);
    persistPrivate(sessionPath(session.session_id), session);
    indexSession(session);
    return session;
  }

  function initializeSession(session, artifacts) {
    assertSession(session);
    const destination = sessionDirectory(session.session_id);
    if (existsSync(destination)) {
      throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_state_exists", "Review the existing Work Session before starting it again.");
    }
    const directory = path.dirname(destination);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    syncPrivateDirectory(root);
    const staging = mkdtempSync(path.join(root, ".session-start-"));
    try {
      for (const [file, value] of artifacts) {
        const relative = path.relative(destination, artifactPath(session, file));
        if (path.dirname(relative) !== "artifacts") {
          throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_state_invalid", "Invalid initial session artifact.");
        }
        persistPrivate(path.join(staging, relative), value);
      }
      persistPrivate(path.join(staging, "session.json"), session);
      indexSession(session);
      renameSync(staging, destination);
      syncPrivateDirectory(directory);
      syncPrivateDirectory(root);
      return session;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  function sessionInventory() {
    const unavailable = new Set();
    const sessions = listSessions(readReplacement, deliveryId => unavailable.add(deliveryId));
    return { sessions, unavailable };
  }

  function removeSession(session) {
    const index = readIndex();
    for (const [alias, sessionIds] of Object.entries(index.aliases)) {
      const remaining = sessionIds.filter((entry) => entry !== session.session_id);
      if (remaining.length > 0) {
        index.aliases[alias] = remaining;
      } else {
        delete index.aliases[alias];
      }
    }
    const sourceBinding = readJson(artifactPath(session, SOURCE_INTENT_BINDING));
    if (sourceBinding) persistPrivate(privateSourcePath(session, SOURCE_INTENT_BINDING), sourceBinding);
    // Active reads discover the session directory even without its index
    // entry. A failed index update must leave the session available to retry.
    persistPrivate(indexPath, index);
    rmSync(sessionDirectory(session.session_id), { force: true, recursive: true });
  }

  function nextReplacementId(previous, baseId) {
    let generation = previous.session_id === baseId ? 1 : 0;
    if (previous.session_id.startsWith(`${baseId}:r`)) generation = Number(previous.session_id.slice(baseId.length + 2)) + 1;
    while (true) {
      const candidate = generation === 0 ? baseId : `${baseId}:r${generation}`;
      const predecessor = readJson(predecessorPath(candidate));
      if (predecessor?.session_id === previous.session_id && !readReplacement(candidate) && !readRecoveredSessionBySessionId(candidate)) return candidate;
      if (!predecessor && !existsSync(sessionDirectory(candidate)) && !readReplacement(candidate) && !readRecoveredSessionBySessionId(candidate) && !readCleanupReceiptBySessionId(candidate)) return candidate;
      generation += 1;
    }
  }

  function prepareReplacement(previous, replacement, artifacts, kind) {
    const existing = readReplacement(previous.session_id);
    if (existing?.state === "activated") {
      throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_replacement_changed", "This source session has already been replaced.");
    }
    if (canonicalDigest(readBySessionId(previous.session_id)) !== canonicalDigest(previous) ||
        replacement.session_id === previous.session_id || readBySessionId(replacement.session_id)) {
      throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_replacement_changed", "The active source session changed before replacement could be prepared.");
    }
    // Mark the successor before writing its state so discovery never exposes
    // an unfinished generation. One journal write later switches all aliases.
    persistPrivate(predecessorPath(replacement.session_id), { session_id: previous.session_id });
    for (const [file, value] of artifacts) persistPrivate(artifactPath(replacement, file), value);
    const validation = validateSession(replacement);
    if (!validation.valid) throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_state_invalid", "The prepared session failed its contract.", validation);
    assertCoordinationOnly(replacement);
    persistPrivate(preparedSessionPath(replacement.session_id), replacement);
    const artifactDigests = artifacts.map(([file, value]) => [file, canonicalDigest(value)]);
    const transition = { kind, previous, replacement, artifactDigests, state: "prepared" };
    persistPrivate(replacementPath(previous.session_id), transition);
    return transition;
  }

  function assertPreparedReplacement(transition) {
    const { previous, replacement } = transition;
    const current = readReplacement(previous.session_id);
    if (canonicalDigest(current) !== canonicalDigest(transition) ||
        canonicalDigest(readSessionFile(preparedSessionPath(replacement.session_id))) !== canonicalDigest(replacement) ||
        transition.artifactDigests.some(([file, digest]) => canonicalDigest(readArtifact(replacement, file)) !== digest)) {
      throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_replacement_changed", "The prepared successor changed before activation.");
    }
  }

  function activateReplacement(transition, outcome) {
    assertPreparedReplacement(transition);
    const { previous } = transition;
    const activated = { ...transition, outcome, state: "activated" };
    persistPrivate(replacementPath(previous.session_id), activated);
    return activated;
  }

  function materializeReplacement(transition) {
    const { previous, replacement } = transition;
    const stored = readReplacement(previous.session_id);
    if (stored?.state !== "activated" || canonicalDigest(stored) !== canonicalDigest(transition)) {
      throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_replacement_changed", "The activated replacement no longer matches the original rebuild.");
    }
    if (!readSessionFile(sessionPath(replacement.session_id))) {
      const prepared = readSessionFile(preparedSessionPath(replacement.session_id));
      if (canonicalDigest(prepared) !== canonicalDigest(replacement)) {
        throw new DeliveryArtWorkSessionStoreError("delivery_art_work_session_state_corrupt", "The activated replacement record could not be verified.");
      }
      writeSession(prepared);
    }
    removeSession(previous);
    rmSync(preparedSessionPath(replacement.session_id), { force: true });
  }

  function readPredecessor(session) {
    const pointer = readJson(predecessorPath(session.session_id));
    const transition = pointer && readReplacement(pointer.session_id);
    return transition?.state === "activated" && transition.replacement.session_id === session.session_id
      ? transition.previous
      : null;
  }

  function rebuildCommandPath(sessionId) {
    return path.join(root, "session-rebuild-commands", `${storageName(sessionId)}.json`);
  }

  function writeRebuildCommandRef(session, commandId) {
    persistPrivate(rebuildCommandPath(session.session_id), { command_id: commandId });
  }

  function readRebuildCommand(session) {
    const reference = readJson(rebuildCommandPath(session.session_id));
    if (!reference) return null;
    const record = readCommandRecord(reference.command_id);
    return record?.action === "reconstruct" && record.replacement_session_id === session.session_id ? record : null;
  }

  function readPendingRebuild(session) {
    if (!session) return null;
    for (const generation of [session, readPredecessor(session)].filter(Boolean)) {
      const record = readRebuildCommand(generation);
      if (record?.state === "pending") return record;
    }
    return null;
  }

  function writeDecisionDraft(workItemId, decision) {
    const validation = validateDecision(decision, { allowIncomplete: true });
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_decision_draft_invalid",
        "Delivery ART work-session decision draft failed its contract.",
        validation,
      );
    }
    atomicWrite(decisionPath(workItemId), decision);
    return decisionPath(workItemId);
  }

  function writeDecision(workItemId, decision) {
    const validation = validateDecision(decision);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_decision_invalid",
        "Delivery ART work-session decision failed its contract.",
        validation,
      );
    }
    if (decision.work_item_id !== workItemId) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_decision_target_mismatch",
        "Delivery ART work-session decision target does not match its storage key.",
      );
    }
    assertCoordinationOnly(decision, "decision");
    atomicWrite(decisionPath(workItemId), decision);
    return decision;
  }

  function readCommandRecord(commandId) {
    return readJson(commandRecordPath(commandId));
  }

  function writeCommandRecord(commandId, record) {
    assertCoordinationOnly(record, "command_record");
    persistPrivate(commandRecordPath(commandId), record);
    return record;
  }

  function readLifecycleContextLedger(sessionId) {
    return readJson(lifecycleContextLedgerPath(sessionId));
  }

  function writeLifecycleContextLedger(sessionId, ledger) {
    if (ledger?.session_id !== sessionId) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_lifecycle_context_session_mismatch",
        "Lifecycle context ledger does not belong to the requested work session.",
      );
    }
    assertCoordinationOnly(ledger, "lifecycle_context_ledger");
    atomicWrite(lifecycleContextLedgerPath(sessionId), ledger);
    return ledger;
  }

  function readDecision(filePath) {
    const persisted = readJson(path.resolve(filePath));
    const decision =
      persisted?.schema_version === 1 &&
      !Object.hasOwn(persisted, "caller_id") &&
      typeof persisted.operator?.id === "string"
        ? { ...persisted, caller_id: persisted.operator.id }
        : persisted;
    const validation = validateDecision(decision);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_decision_invalid",
        "Delivery ART work-session decision failed its contract.",
        validation,
      );
    }
    return decision;
  }

  function readAcceptedDecision(workItemId) {
    try {
      return readDecision(decisionPath(workItemId));
    } catch (error) {
      if (error?.code !== "delivery_art_work_session_decision_invalid") throw error;
      return null;
    }
  }

  function writeArtifact(session, relativeFile, value) {
    if (PRIVATE_SOURCE_ARTIFACT.test(relativeFile)) {
      persistPrivate(privateSourcePath(session, relativeFile), value);
      // Keep the acknowledged active view readable by the previous runtime.
      // An interrupted update leaves its prior committed view available.
      persistPrivate(artifactPath(session, relativeFile), value);
      return;
    }
    persistPrivate(artifactPath(session, relativeFile), value);
  }

  function readArtifact(session, relativeFile) {
    if (PRIVATE_SOURCE_ARTIFACT.test(relativeFile)) {
      const activePath = artifactPath(session, relativeFile);
      if (existsSync(activePath) || existsSync(sessionPath(session.session_id))) return readJson(activePath);
      return readJson(privateSourcePath(session, relativeFile));
    }
    return readJson(artifactPath(session, relativeFile));
  }

  function writeArchitectureSupersessionReceipt(receipt) {
    const validation = validateArchitectureSupersessionReceipt(receipt);
    if (
      !validation.valid ||
      receipt.integrity?.content_digest !== canonicalDigest({
        ...receipt,
        integrity: { content_digest: null },
      })
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_supersession_receipt_invalid",
        "Architecture supersession receipt failed its integrity contract.",
        validation,
      );
    }
    assertCoordinationOnly(receipt, "architecture_supersession_receipt");
    persistPrivate(architectureSupersessionReceiptPath(receipt.receipt_id), receipt);
    return receipt;
  }

  function readRecoveryReceiptBySessionId(sessionId) {
    const receipt = readJson(recoveryReceiptPath(sessionId));
    if (!receipt) return null;
    const validation = validateRecoveryReceipt(receipt);
    const active = readSessionFile(sessionPath(sessionId));
    const archived = readSessionFile(path.join(
      recoveredSessionDirectory(sessionId),
      "session.json",
    ));
    if (
      !validation.valid ||
      receipt.session_id !== sessionId ||
      Boolean(active) === Boolean(archived) ||
      canonicalDigest(active ?? archived) !== receipt.session_digest ||
      receipt.integrity?.content_digest !== canonicalDigest({
        ...receipt,
        integrity: { content_digest: null },
      })
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_recovery_receipt_invalid",
        "Work-session recovery receipt failed its binding or integrity contract.",
        validation,
      );
    }
    return receipt;
  }

  function archiveRecoveredSession(session, receipt) {
    const validation = validateRecoveryReceipt(receipt);
    if (
      !validation.valid ||
      receipt.session_id !== session.session_id ||
      receipt.delivery_id !== session.delivery_id ||
      receipt.landing_unit_id !== session.landing_unit_id ||
      receipt.caller_id !== session.caller_id ||
      receipt.operator_id !== session.operator.id ||
      !session.covered_work_item_ids.includes(receipt.work_item_id) ||
      receipt.session_revision !== session.updated_at ||
      receipt.session_digest !== canonicalDigest(session) ||
      receipt.integrity?.content_digest !== canonicalDigest({
        ...receipt,
        integrity: { content_digest: null },
      })
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_recovery_receipt_invalid",
        "Work-session recovery receipt does not bind the exact archived session.",
        validation,
      );
    }
    assertCoordinationOnly(receipt, "recovery_receipt");
    const existing = readRecoveryReceiptBySessionId(session.session_id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_recovery_receipt_conflict",
        "A different recovery receipt already exists for this session.",
      );
    }
    const activeDirectory = sessionDirectory(session.session_id);
    const archivedDirectory = recoveredSessionDirectory(session.session_id);
    const active = readSessionFile(path.join(activeDirectory, "session.json"));
    const archived = readSessionFile(path.join(archivedDirectory, "session.json"));
    if (
      Boolean(active) === Boolean(archived) ||
      canonicalDigest(active ?? archived) !== receipt.session_digest
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_recovery_archive_conflict",
        "Exactly one matching active or archived session must exist.",
      );
    }
    if (!existing) atomicWrite(recoveryReceiptPath(session.session_id), receipt);
    if (active) {
      mkdirSync(path.dirname(archivedDirectory), { recursive: true, mode: 0o700 });
      renameSync(activeDirectory, archivedDirectory);
    }
    const index = readIndex();
    for (const [alias, sessionIds] of Object.entries(index.aliases)) {
      const remaining = sessionIds.filter((id) => id !== session.session_id);
      if (remaining.length) index.aliases[alias] = remaining;
      else delete index.aliases[alias];
    }
    atomicWrite(indexPath, index);
    return receipt;
  }

  function assertResourceManifestBinding(session, manifest) {
    const sharedWorktree = deliveryArtWorktreeRelativePath(session);
    const instanceWorktree = sourceWorktreeRelativePath(sharedWorktree, instanceSource);
    const bindingErrors = [];
    if (
      manifest.session_id !== session.session_id ||
      manifest.delivery_id !== session.delivery_id ||
      manifest.landing_unit_id !== session.landing_unit_id
    ) {
      bindingErrors.push("manifest identity does not match the work session");
    }
    const gitTypes = [
      "git-worktree",
      "git-local-branch",
      "git-remote-branch",
    ];
    for (const resourceType of gitTypes) {
      const resources = manifest.resources.filter(
        (resource) => resource.resource_type === resourceType,
      );
      if (resources.length !== 1) {
        bindingErrors.push(`manifest requires exactly one ${resourceType}`);
        continue;
      }
      const [resource] = resources;
      if (resource.locator.repo !== session.owner_repo) {
        bindingErrors.push(`${resourceType} repo does not match the session owner`);
      }
      if (
        resourceType === "git-worktree" &&
        resource.locator.workspace_relative_path !== sharedWorktree &&
        resource.locator.workspace_relative_path !== instanceWorktree
      ) {
        bindingErrors.push("git-worktree path does not match the Landing Unit");
      }
      if (
        resourceType !== "git-worktree" &&
        resource.locator.branch !== session.landing_unit.branch
      ) {
        bindingErrors.push(`${resourceType} branch does not match the Landing Unit`);
      }
      if (
        resourceType === "git-local-branch" &&
        resource.locator.base_ref !== session.landing_unit.base_ref
      ) {
        bindingErrors.push("git-local-branch base does not match the Landing Unit");
      }
      if (
        resourceType === "git-remote-branch" &&
        resource.locator.remote !== "origin"
      ) {
        bindingErrors.push("git-remote-branch must use the governed origin remote");
      }
    }
    const managedResources = manifest.resources.filter(
      (resource) => resource.resource_type === "managed-session-state",
    );
    if (managedResources.length > 1) {
      bindingErrors.push("manifest permits at most one managed-session-state resource");
    }
    if (
      managedResources[0] &&
      managedResources[0].locator.relative_path !==
        path.posix.join("managed", storageName(session.session_id))
    ) {
      bindingErrors.push("managed-session-state path does not match the session allowlist");
    }
    if (bindingErrors.length > 0) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_resource_manifest_mismatch",
        "Resource manifest authority does not match this work session.",
        { errors: bindingErrors },
      );
    }
  }

  function readResourceManifest(session) {
    const manifest = readArtifact(session, session.artifacts.resource_manifest_file);
    if (!manifest) {
      return null;
    }
    const validation = validateResourceManifest(manifest);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_resource_manifest_invalid",
        "Delivery ART work-session resource manifest failed its contract.",
        validation,
      );
    }
    assertResourceManifestBinding(session, manifest);
    return manifest;
  }

  function writeResourceManifest(session, manifest) {
    const validation = validateResourceManifest(manifest);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_resource_manifest_invalid",
        "Delivery ART work-session resource manifest failed its contract.",
        validation,
      );
    }
    assertResourceManifestBinding(session, manifest);
    assertCoordinationOnly(manifest, "resource_manifest");
    writeArtifact(session, session.artifacts.resource_manifest_file, manifest);
    return manifest;
  }

  function readCleanupReceiptBySessionId(sessionId) {
    const receipt = readJson(cleanupReceiptPath(sessionId));
    if (!receipt) {
      return null;
    }
    const validation = validateCleanupReceipt(receipt);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_receipt_invalid",
        "Delivery ART work-session cleanup receipt failed its contract.",
        validation,
      );
    }
    if (receipt.session_id !== sessionId) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_receipt_mismatch",
        "Cleanup receipt does not match its retained session identity.",
      );
    }
    return receipt;
  }

  function readCleanupReceiptsByAlias(alias, deliveryId = null) {
    const ids = indexedSessionIds(readCleanupIndex(), alias);
    const ref = /^work-item-[1-9][0-9]*$/.test(alias)
      ? `openproject://work_packages/${alias.slice("work-item-".length)}` : null;
    const receipts = ids.map(id => readCleanupReceiptBySessionId(id));
    if (new Set(ids).size !== ids.length || receipts.some(receipt => !receipt ||
        (deliveryId && receipt.delivery_id !== deliveryId) ||
        (ref && (!Array.isArray(receipt.protected_evidence_refs) || !receipt.protected_evidence_refs.includes(ref))))) {
      throw Object.assign(new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_index_corrupt",
        "The saved cleanup records do not match this work item. Check the retained receipts before retrying.",
      ), { statusCode: 503 });
    }
    return receipts.sort((a, b) => Date.parse(a.finalized_at) - Date.parse(b.finalized_at) ||
      a.session_id.localeCompare(b.session_id));
  }

  function readCleanupReceiptByAlias(alias) {
    const receipts = readCleanupReceiptsByAlias(alias);
    if (receipts.length > 1) {
      const conflict = new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_alias_ambiguous",
        `Alias ${alias} resolves to more than one cleanup receipt.`,
      );
      conflict.statusCode = 409;
      throw conflict;
    }
    return receipts[0] ?? null;
  }

  function readCleanupManifestBySessionId(sessionId) {
    const manifest = readJson(cleanupManifestPath(sessionId));
    if (!manifest) {
      return null;
    }
    const validation = validateResourceManifest(manifest);
    if (!validation.valid || manifest.session_id !== sessionId) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_manifest_invalid",
        "Retained cleanup manifest failed its contract or session binding.",
        validation,
      );
    }
    return manifest;
  }

  function writeCleanupManifest(session, manifest, receipt) {
    const validation = validateResourceManifest(manifest);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_manifest_invalid",
        "Terminal cleanup manifest failed its contract.",
        validation,
      );
    }
    assertResourceManifestBinding(session, manifest);
    if (
      manifest.cleanup.state !== "complete" ||
      receipt.closed_by !== session.operator.id ||
      receipt.session_id !== session.session_id ||
      receipt.delivery_id !== session.delivery_id ||
      receipt.landing_unit_id !== session.landing_unit_id ||
      receipt.resources.length !== manifest.resources.length ||
      manifest.resources.some(resource => !receipt.resources.some(entry =>
        ["resource_id", "resource_type", "ownership_provenance", "retention_class", "outcome"]
          .every(field => resource[field] === entry[field]))) ||
      receipt.manifest.generation !== manifest.generation ||
      receipt.manifest.content_digest !== canonicalDigest(manifest)
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_manifest_mismatch",
        "Terminal cleanup manifest does not match its cleanup receipt.",
      );
    }
    assertCoordinationOnly(manifest, "cleanup_manifest");
    const existing = readCleanupManifestBySessionId(session.session_id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(manifest)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_manifest_conflict",
        "A different terminal cleanup manifest already exists for this session.",
      );
    }
    if (!existing) {
      persistPrivate(cleanupManifestPath(session.session_id), manifest);
    }
    return existing ?? manifest;
  }

  function writeCleanupReceipt(session, receipt) {
    const validation = validateCleanupReceipt(receipt);
    if (!validation.valid) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_receipt_invalid",
        "Delivery ART work-session cleanup receipt failed its contract.",
        validation,
      );
    }
    if (receipt.session_id !== session.session_id) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_receipt_mismatch",
        "Cleanup receipt does not belong to this work session.",
      );
    }
    assertCoordinationOnly(receipt, "cleanup_receipt");
    const existing = readCleanupReceiptBySessionId(session.session_id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_cleanup_receipt_conflict",
        "A different terminal cleanup receipt already exists for this session.",
      );
    }
    if (!existing) {
      persistPrivate(cleanupReceiptPath(session.session_id), receipt);
    }
    const index = readCleanupIndex();
    for (const alias of session.aliases) {
      index.aliases[alias] = [
        ...new Set([...(index.aliases[alias] ?? []), session.session_id]),
      ].sort();
    }
    persistPrivate(cleanupIndexPath, index);
    return existing ?? receipt;
  }

  function managedStateRoot(session) {
    return path.join(root, "managed", storageName(session.session_id));
  }

  function managedStatePath(session, relativePath) {
    const managedRoot = managedStateRoot(session);
    const expectedPrefix = path.posix.join(
      "managed",
      storageName(session.session_id),
    );
    if (
      relativePath !== expectedPrefix &&
      !relativePath.startsWith(`${expectedPrefix}/`)
    ) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_managed_state_outside_allowlist",
        "Managed session state is outside the session allowlist.",
      );
    }
    const resolved = path.resolve(root, relativePath);
    if (resolved !== managedRoot && !resolved.startsWith(`${managedRoot}${path.sep}`)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_managed_state_outside_allowlist",
        "Managed session state escapes the session allowlist.",
      );
    }
    return resolved;
  }

  function inspectManagedResource(session, resource) {
    if (["removed", "retained"].includes(resource.outcome)) return resource;
    if (
      resource.ownership_provenance !== "session-created" ||
      resource.retention_class !== "retire-on-terminal-close"
    ) {
      return { ...resource, outcome: "retained", last_error: null };
    }
    if (resource.locator.ownership_marker !== session.session_id) {
      return {
        ...resource,
        outcome: "blocked",
        last_error: "managed-state ownership marker does not match the session",
      };
    }
    let target;
    try {
      target = managedStatePath(session, resource.locator.relative_path);
    } catch (error) {
      return { ...resource, outcome: "blocked", last_error: error.message };
    }
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) return { ...resource, outcome: "removed", last_error: null };
    const markerFile = path.join(managedStateRoot(session), ".ownership.json");
    if (!info.isDirectory() || realpathSync(target) !== path.join(realpathSync(root), resource.locator.relative_path) ||
        !lstatSync(markerFile, { throwIfNoEntry: false })?.isFile()) {
      return { ...resource, outcome: "blocked", last_error: "managed-state directory or ownership marker is unsafe" };
    }
    const marker = readJson(markerFile);
    if (marker?.session_id !== session.session_id) {
      return {
        ...resource,
        outcome: "blocked",
        last_error: "managed-state ownership marker is missing or mismatched",
      };
    }
    const prior = previousRemoval(root, session, resource);
    return prior ? { ...resource, outcome: "blocked", last_error: prior }
      : { ...resource, outcome: "eligible", last_error: null };
  }

  function retireManagedResource(session, resource) {
    const inspected = inspectManagedResource(session, resource);
    if (["removed", "retained"].includes(inspected.outcome)) {
      return;
    }
    if (inspected.outcome !== "eligible") {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_managed_state_not_eligible",
        inspected.last_error ?? "Managed state is not eligible for retirement.",
      );
    }
    beginRemoval(root, session, inspected);
    rmSync(managedStatePath(session, resource.locator.relative_path), {
      recursive: true,
    });
  }

  async function withLock(alias, operation) {
    const lockDirectory = path.join(root, "locks");
    const lockPath = path.join(lockDirectory, `${storageName(alias)}.lock`);
    if (pendingLocks.has(lockPath)) {
      throw new DeliveryArtWorkSessionStoreError(
        "delivery_art_work_session_locked",
        `Another work-session operation is active for ${alias}.`,
        { state: "active" },
      );
    }
    pendingLocks.add(lockPath);
    mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
    try {
      retireLegacyLock(lockPath, alias);

      let release;
      try {
        release = await lockfile.lock(lockPath, {
          lockfilePath: lockPath,
          realpath: false,
          retries: 0,
          stale: LOCK_STALE_MS,
          update: LOCK_UPDATE_MS,
        });
      } catch (error) {
        if (error?.code === "ELOCKED") {
          throw new DeliveryArtWorkSessionStoreError(
            "delivery_art_work_session_locked",
            `Another work-session operation is active for ${alias}.`,
            { state: "active" },
          );
        }
        throw error;
      }

      try {
        return await operation();
      } finally {
        await release();
      }
    } finally {
      pendingLocks.delete(lockPath);
    }
  }

  return {
    activateReplacement,
    assertPreparedReplacement,
    materializeReplacement,
    nextReplacementId,
    prepareReplacement,
    readPredecessor,
    readPendingRebuild,
    readReplacement,
    retainLegacySource,
    writeRebuildCommandRef,
    archiveRecoveredSession,
    architectureSupersessionReceiptPath,
    artifactPath,
    commandRecordPath,
    cleanupManifestPath,
    cleanupReceiptPath,
    decisionPath,
    inspectManagedResource,
    listRecoveredSessions,
    initializeSession,
    listSessions,
    sessionInventory,
    managedStateRoot,
    readArtifact,
    readByAlias,
    readBySessionId,
    readCommandRecord,
    readCleanupReceiptByAlias,
    readCleanupReceiptsByAlias,
    readCleanupReceiptBySessionId,
    readCleanupManifestBySessionId,
    readDecision,
    readAcceptedDecision,
    readRebuildCommand,
    readLifecycleContextLedger,
    readResourceManifest,
    readRecoveryReceiptBySessionId,
    readRecoveredSessionBySessionId,
    recoveredSessionDirectory,
    removeSession,
    retireManagedResource,
    root,
    withLock,
    writeArtifact,
    writeArchitectureSupersessionReceipt,
    writeCleanupReceipt,
    writeCleanupManifest,
    writeDecisionDraft,
    writeDecision,
    writeLifecycleContextLedger,
    writeCommandRecord,
    writeResourceManifest,
    writeSession,
  };
}
