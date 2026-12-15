import { lstatSync, mkdtempSync as createDirectorySync } from "node:fs";
import { lstat, mkdtemp as createDirectory, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

// Test-file teardown runs after per-test hooks have stopped servers and workers.
// Keep the exact directories created here. Never scan the shared temp directory.
const created = new Map();

function checkPrefix(prefix) {
  if (path.dirname(prefix) !== tmpdir() || !/^[\w-]+-$/.test(path.basename(prefix))) {
    throw new Error("Expected a direct test directory prefix under the temporary directory");
  }
}

export function mkdtempSync(prefix) {
  checkPrefix(prefix);
  const directory = createDirectorySync(prefix);
  created.set(directory, lstatSync(directory, { bigint: true }));
  return directory;
}

export async function mkdtemp(prefix) {
  checkPrefix(prefix);
  const directory = await createDirectory(prefix);
  created.set(directory, await lstat(directory, { bigint: true }));
  return directory;
}

after(async () => {
  const errors = [];
  for (const [directory, original] of created) {
    try {
      const current = await lstat(directory, { bigint: true });
      if (!current.isDirectory() || current.dev !== original.dev ||
          current.ino !== original.ino || current.birthtimeNs !== original.birthtimeNs) {
        throw new Error(`Test directory was replaced, preserving ${directory}`);
      }
      await rm(directory, { recursive: true });
    } catch (error) {
      // Some tests explicitly retire their own root earlier.
      if (error.code !== "ENOENT") errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Test directory cleanup failed");
});
