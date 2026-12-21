import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { writePrivateJson } from "../persistence/private-file-transactions.js";
import path from "node:path";

export class RepositoryCustodyStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RepositoryCustodyStoreError";
    this.code = code;
  }
}

function storageKey(requestId) {
  return createHash("sha256").update(requestId).digest("hex");
}

function atomicWrite(filePath, value) {
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, filePath);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLock(lockPath) {
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return {};
  }
}

export function repositoryCustodyStateRoot(env = process.env) {
  if (env.OOS_REPOSITORY_CUSTODY_STATE_ROOT) {
    return path.resolve(env.OOS_REPOSITORY_CUSTODY_STATE_ROOT);
  }
  const stateHome = env.XDG_STATE_HOME
    ? path.resolve(env.XDG_STATE_HOME)
    : path.join(env.HOME ? path.resolve(env.HOME) : homedir(), ".local", "state");
  return path.join(stateHome, "operator-orchestration-service", "repository-custody");
}

export function createRepositoryCustodyStore({ root = repositoryCustodyStateRoot() } = {}) {
  const records = path.join(root, "records");
  const locks = path.join(root, "locks");
  const attachmentNotes = path.join(root, "attachment-notes");
  mkdirSync(records, { recursive: true, mode: 0o700 });
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  mkdirSync(attachmentNotes, { recursive: true, mode: 0o700 });
  // A single disposable local snapshot avoids decoding every request on
  // restart. Membership and each file version are always checked separately.
  const snapshot = path.join(root, "register-index-v1.json");
  const maxIndexBytes = 8 * 1024 * 1024;
  const catalog = new Map();
  let loaded = false;
  function restoreIndex() {
    if (loaded) return;
    loaded = true;
    try {
      if (!existsSync(snapshot) || statSync(snapshot).size > maxIndexBytes) return;
      const { entries, checksum } = JSON.parse(readFileSync(snapshot, "utf8"));
      if (!Array.isArray(entries) || storageKey(JSON.stringify(entries)) !== checksum) return;
      for (const item of entries) {
        if (typeof item?.requestId !== "string" || storageKey(item.requestId) !== item.key ||
            typeof item.version !== "string" || catalog.has(item.key)) {
          catalog.clear();
          return;
        }
        catalog.set(item.key, item);
      }
    } catch { catalog.clear(); }
  }

  function saveIndex(entries) {
    try {
      const data = { entries, checksum: storageKey(JSON.stringify(entries)) };
      if (Buffer.byteLength(JSON.stringify(data, null, 2)) + 1 <= maxIndexBytes) {
        writePrivateJson(snapshot, data);
      }
    } catch { /* Optional acceleration. Canonical reads also work on read-only storage. */ }
  }
  let window;
  function directoryVersion() {
    const info = statSync(records, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":");
  }
  function fileVersion(file) {
    const info = statSync(file, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  }

  function indexedRecords() {
    restoreIndex();
    let changed = false;
    const names = readdirSync(records).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    const present = new Set(names.map(name => name.slice(0, -5)));
    for (const key of catalog.keys()) {
      if (!present.has(key)) {
        verifiedRows.delete(catalog.get(key).requestId);
        catalog.delete(key);
        changed = true;
      }
    }
    for (const name of names) {
      const key = name.slice(0, -5);
      const version = fileVersion(path.join(records, name));
      if (catalog.get(key)?.version === version) continue;
      if (catalog.has(key)) verifiedRows.delete(catalog.get(key).requestId);
      let value;
      try { value = JSON.parse(readFileSync(path.join(records, name), "utf8")); }
      catch { throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "Repository custody index could not read a canonical request."); }
      if (!value?.request?.request_id || storageKey(value.request.request_id) !== key ||
          !["succeeded", "failed", "denied", "applying"].includes(value.status)) {
        throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "Repository custody index identity is invalid.");
      }
      const providerId = value.provider_readback?.repository_identity?.provider_repository_id ??
        value.provider_operation?.provider_repository_id ?? value.request.target?.provider_repository_id ?? null;
      if (value.status === "succeeded" && !/^[1-9][0-9]*$/.test(providerId)) {
        throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "A successful repository record has no provider identity.");
      }
      changed = true;
      catalog.set(key, { key, version, requestId: value.request.request_id, providerId,
        orderId: value.receipt_ref?.digest ?? value.request.request_id,
        correlation: value.request.correlation?.correlation_id, status: value.status,
        time: value.receipt?.completed_at ?? value.request.requested_at });
    }
    const entries = [...catalog.values()];
    if (changed) saveIndex(entries);
    return entries;
  }

  function recordPath(requestId) {
    return path.join(records, `${storageKey(requestId)}.json`);
  }

  // Only retain the small, validated register rows for this store. Check the
  // original bytes on each read, including after a restart or external edit.
  const verifiedRows = new Map();
  const maxRows = 10_000;
  // Bound resident text as well as entry count, including long historical IDs.
  // Oversized entries still work and are verified again on the next read.
  const maxRowBytes = 1536;
  function read(requestId, project) {
    const target = recordPath(requestId);
    if (!existsSync(target)) return null;
    let record, digest;
    try {
      const content = readFileSync(target);
      if (project) {
        digest = storageKey(content);
        const prior = verifiedRows.get(requestId);
        if (prior?.digest === digest && prior.project === project) return { ...prior.row };
      }
      record = JSON.parse(content.toString("utf8"));
      if (record?.request?.request_id !== requestId) {
        throw new Error("request identity mismatch");
      }
    } catch (error) {
      throw new RepositoryCustodyStoreError(
        "repository_custody_state_corrupt",
        `Repository custody state could not be read: ${error.message}`,
      );
    }
    if (!project) return record;
    const row = project(record);
    if (Buffer.byteLength(JSON.stringify(row)) > maxRowBytes) return row;
    if (verifiedRows.size >= maxRows && !verifiedRows.has(requestId)) {
      verifiedRows.delete(verifiedRows.keys().next().value);
    }
    verifiedRows.set(requestId, {digest, project, row});
    return { ...row };
  }

  function persist(record, { replaceMutable = false, replaceRetryable = false } = {}) {
    const requestId = record?.request?.request_id;
    if (typeof requestId !== "string" || !requestId) {
      throw new RepositoryCustodyStoreError(
        "repository_custody_state_invalid",
        "Repository custody state requires a request identity.",
      );
    }
    const existing = read(requestId);
    if (existing) {
      if (existing.request.request_digest !== record.request.request_digest) {
        throw new RepositoryCustodyStoreError(
          "repository_custody_idempotency_conflict",
          "Repository custody request id is already bound to different content.",
        );
      }
      if (
        (replaceMutable && (existing.status === "applying" || existing.retryable === true)) ||
        (replaceRetryable && existing.retryable === true)
      ) {
        atomicWrite(recordPath(requestId), record);
        return record;
      }
      return existing;
    }
    atomicWrite(recordPath(requestId), record);
    return record;
  }

  function readAttachmentNote(requestId) {
    try {
      return JSON.parse(readFileSync(path.join(attachmentNotes, `${storageKey(requestId)}.json`), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "The retained attachment note could not be read.");
    }
  }

  function withRequestLock(requestId, operation) {
    if (typeof requestId !== "string" || !requestId) {
      throw new RepositoryCustodyStoreError(
        "repository_custody_state_invalid",
        "Repository custody state requires a request identity.",
      );
    }
    const lock = path.join(locks, `${storageKey(requestId)}.lock`);
    if (existsSync(lock)) {
      if (processAlive(readLock(lock).pid)) {
        throw new RepositoryCustodyStoreError(
          "repository_custody_state_busy",
          "Repository custody state is being updated concurrently.",
        );
      }
      unlinkSync(lock);
    }
    const token = randomUUID();
    let descriptor;
    let acquired = false;
    const release = () => {
      if (descriptor !== null && descriptor !== undefined) closeSync(descriptor);
      descriptor = null;
      if (acquired && existsSync(lock) && readLock(lock).token === token) {
        unlinkSync(lock);
      }
    };
    try {
      try {
        descriptor = openSync(lock, "wx", 0o600);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new RepositoryCustodyStoreError(
            "repository_custody_state_busy",
            "Repository custody state is being updated concurrently.",
          );
        }
        throw error;
      }
      acquired = true;
      writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, token })}\n`);
      closeSync(descriptor);
      descriptor = null;
      const result = operation({
        current: read(requestId),
        putAttachmentNote(record) {
          const previous = readAttachmentNote(requestId);
          if (previous && JSON.stringify(previous) !== JSON.stringify(record)) {
            throw new RepositoryCustodyStoreError("repository_custody_idempotency_conflict", "The attachment note is already bound to the original request.");
          }
          if (!previous) atomicWrite(path.join(attachmentNotes, `${storageKey(requestId)}.json`), record);
        },
        put(record, options = {}) {
          if (record?.request?.request_id !== requestId) {
            throw new RepositoryCustodyStoreError(
              "repository_custody_state_invalid",
              "Repository custody transaction cannot change request identity.",
            );
          }
          return persist(record, options);
        },
      });
      if (result && typeof result.then === "function") {
        return result.finally(release);
      }
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  return {
    get: requestId => read(requestId),
    getAttachmentNote: readAttachmentNote,
    list({ cursor = null, limit = 25, view = "requests", providerRepositoryId = null, proposalId = null } = {}, project) {
      if (
        (cursor !== null && !/^[a-f0-9]{64}$/.test(cursor)) ||
        !Number.isInteger(limit) || limit < 1 || limit > 25 ||
        !["requests", "register"].includes(view) ||
        providerRepositoryId !== null && !/^[1-9][0-9]*$/.test(providerRepositoryId) ||
        proposalId !== null && !/^idea-[1-9][0-9]*$/.test(proposalId)
      ) {
        throw new RepositoryCustodyStoreError(
          "repository_custody_page_invalid",
          "Repository custody pages require a valid cursor and a limit from 1 to 25.",
        );
      }
      if (view === "register" || providerRepositoryId !== null || proposalId !== null) {
        const history = view === "requests" && providerRepositoryId !== null && proposalId === null;
        const scope = { view, providerRepositoryId, proposalId, ...(history ? { order: "time-v1" } : {}) };
        const selection = JSON.stringify(scope);
        const revision = directoryVersion();
        // Every traversal validates the catalog once. Continuations reuse only
        // its ordering, and always recheck and reread the selected originals.
        if (!cursor || window?.selection !== selection || window.revision !== revision) {
          let entries = indexedRecords().filter(item =>
            (providerRepositoryId === null || item.providerId === providerRepositoryId) &&
            (proposalId === null || item.correlation === `repo-request://proposal/${proposalId}`));
          if (view === "register") {
            const latest = new Map();
            for (const item of entries.filter(item => item.status === "succeeded")) {
              const previous = latest.get(item.providerId);
              if (!previous || item.time > previous.time || item.time === previous.time && item.requestId > previous.requestId) latest.set(item.providerId, item);
            }
            entries = [...latest.values()];
          }
          entries = entries.map(item => ({ ...item, cursor: storageKey(JSON.stringify({ ...scope, revision,
            identity: view === "register" ? item.providerId : item.key })) }));
          if (history) {
            // Match the timeline even when the directory contains equal completion times.
            const instant = item => Date.parse(item.time);
            if (entries.some(item => !Number.isFinite(instant(item)))) {
              throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "Repository history has an invalid timestamp.");
            }
            entries.sort((a, b) => instant(a) - instant(b) || a.orderId.localeCompare(b.orderId) || a.key.localeCompare(b.key));
          } else entries.sort((a, b) => a.cursor.localeCompare(b.cursor));
          window = { selection, revision, entries, positions: new Map(entries.map((entry, i) => [entry.cursor, i])) };
        }
        const start = cursor === null ? 0 : window.positions.get(cursor) + 1;
        if (!Number.isSafeInteger(start)) {
          throw new RepositoryCustodyStoreError("repository_custody_page_invalid", "Repository selection changed. Refresh the register.");
        }
        const page = window.entries.slice(start, start + limit);
        const rows = page.map(item => {
          const row = read(item.requestId, project);
          if (!row || fileVersion(recordPath(item.requestId)) !== item.version) {
            window = undefined;
            throw new RepositoryCustodyStoreError("repository_custody_state_corrupt", "Repository record changed during the read.");
          }
          return row;
        });
        if (revision !== directoryVersion()) {
          window = undefined;
          throw new RepositoryCustodyStoreError("repository_custody_page_invalid", "Repository selection changed. Refresh the register.");
        }
        return { records: rows, next_cursor: start + page.length < window.entries.length ? page.at(-1).cursor : null };
      }
      const keys = readdirSync(records)
        .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
        .map((name) => name.slice(0, -5))
        .filter((key) => cursor === null || key > cursor)
        .sort();
      const page = keys.slice(0, limit).map((key) => {
        try {
          const value = JSON.parse(readFileSync(path.join(records, `${key}.json`), "utf8"));
          if (storageKey(value?.request?.request_id ?? "") !== key) {
            throw new Error("request identity mismatch");
          }
          return read(value.request.request_id);
        } catch (error) {
          throw new RepositoryCustodyStoreError(
            "repository_custody_state_corrupt",
            `Repository custody state could not be read: ${error.message}`,
          );
        }
      });
      return {
        records: page,
        next_cursor: keys.length > limit ? keys[limit - 1] : null,
      };
    },
    put(record, options = {}) {
      const requestId = record?.request?.request_id;
      return withRequestLock(requestId, ({ put }) => put(record, options));
    },
    transact(requestId, operation) {
      return withRequestLock(requestId, operation);
    },
  };
}
