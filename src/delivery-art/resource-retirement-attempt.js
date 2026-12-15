import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { syncPrivateDirectory } from "../persistence/private-file-transactions.js";
import { canonicalDigest } from "./canonical-json.js";

// The result of a Git command can be lost after it takes effect. A second
// observation of the same name and head cannot distinguish reuse. The
// exclusive file is evidence of an attempt only, never evidence of success.
const uncertain = "A previous removal was attempted. Verify the resource before retrying cleanup.";

function attemptPath(root, session, resource) {
  if (!root || !path.isAbsolute(root) || !session?.session_id || !resource?.resource_type) {
    throw new Error("Private retirement state and an exact session resource are required.");
  }
  // The manifest permits one of each type. Keep this key independent
  // of mutable Git evidence and of any spelling of the resource ID.
  const subject = { session_id: session.session_id, resource_type: resource.resource_type };
  return path.join(root, `retirement-${canonicalDigest(subject).slice(7)}.json`);
}

function assertPrivateRoot(root) {
  const info = lstatSync(root);
  if (!info.isDirectory() || realpathSync(root) !== root ||
      info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error("Resource retirement needs a private state directory.");
  }
}

export function previousRemoval(root, session, resource) {
  const file = attemptPath(root, session, resource);
  if (!lstatSync(root, { throwIfNoEntry: false })) return null;
  assertPrivateRoot(root);
  return lstatSync(file, { throwIfNoEntry: false }) ? uncertain : null;
}

export function beginRemoval(root, session, resource) {
  const file = attemptPath(root, session, resource);
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    mkdirSync(root, { mode: 0o700 });
    syncPrivateDirectory(path.dirname(root));
  }
  assertPrivateRoot(root);
  let descriptor;
  try {
    descriptor = openSync(file, "wx", 0o600);
    writeFileSync(descriptor, JSON.stringify({
      schema_version: 1, artifact_type: "resource_retirement_attempt", session_id: session.session_id,
      resource_type: resource.resource_type, resource_digest: canonicalDigest(resource),
      attempted_at: new Date().toISOString(),
    }) + "\n");
    fsyncSync(descriptor);
    syncPrivateDirectory(root);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(uncertain);
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
