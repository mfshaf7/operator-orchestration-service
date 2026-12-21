import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

// This is a fast check on the build instructions. CI also verifies the files
// in both built images against the tracked sources, using the runtime user.
test("the shared runtime stage copies every runtime contract directory for the node user", () => {
  const directories = readdirSync(new URL("../contracts/", import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== "console-source-authority")
    .map(entry => entry.name).sort();
  assert.ok(directories.length > 0);
  const lines = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8")
    .split(/\r?\n/).map(line => line.trim().replace(/\s+/g, " "));
  const start = lines.findIndex(line => /^FROM .* AS runtime$/i.test(line));
  assert.notEqual(start, -1, "missing shared runtime stage");
  const end = lines.findIndex((line, index) => index > start && /^FROM /i.test(line));
  assert.notEqual(end, -1, "missing final stages");
  const copies = lines.slice(start + 1, end)
    .filter(line => line.startsWith("COPY --chown=node:node contracts/")).sort();
  assert.deepEqual(copies, directories.map(name => `COPY --chown=node:node contracts/${name} ./contracts/${name}`).sort());
});
