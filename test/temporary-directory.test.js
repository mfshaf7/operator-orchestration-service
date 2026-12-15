import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const helper = new URL("../test-fixtures/temporary-directory.js", import.meta.url).href;

for (const scenario of ["success", "failure", "replacement"]) {
  test(`scratch teardown preserves other work on ${scenario}`, async (t) => {
    const sandbox = await mkdtemp(path.join(tmpdir(), "oos-cleanup-check-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const keep = path.join(sandbox, "oos-test-existing");
    await writeFile(keep, "keep");
    const env = { ...process.env, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox };
    delete env.NODE_TEST_CONTEXT;
    const fixture = path.join(sandbox, "fixture.mjs");
    await writeFile(fixture, `
      import { mkdtemp, mkdtempSync } from ${JSON.stringify(helper)};
      import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import path from "node:path";
      import test from "node:test";
      import assert from "node:assert/strict";
      test("fixture", async () => {
        await assert.rejects(mkdtemp(path.join(tmpdir(), "nested", "oos-test-")), /direct test/);
        assert.throws(() => mkdtempSync(path.join(tmpdir(), "nested", "sync-test-")), /direct test/);
        const sync = mkdtempSync(path.join(tmpdir(), "sync-test-"));
        await writeFile(path.join(sync, "evidence"), "disposable");
        const root = await mkdtemp(path.join(tmpdir(), "oos-test-"));
        await symlink(path.join(tmpdir(), "oos-test-existing"), path.join(root, "link"));
        await writeFile(path.join(tmpdir(), "created"), path.basename(root));
        if (process.env.CASE === "failure") throw new Error("intentional failure");
        if (process.env.CASE === "replacement") {
          await rename(root, root + "-original");
          await mkdir(root);
          await writeFile(path.join(root, "preserved"), "different work");
        }
      });
    `);
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fixture], { encoding: "utf8", env: { ...env, CASE: scenario }, timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, scenario === "success" ? 0 : 1, result.stdout + result.stderr);
    if (scenario === "failure") assert.match(result.stdout, /intentional failure/);
    if (scenario === "replacement") assert.match(result.stdout, /Test directory cleanup failed/);
    assert.equal(await readFile(keep, "utf8"), "keep");
    const root = await readFile(path.join(sandbox, "created"), "utf8");
    if (scenario === "replacement") {
      assert.ok(!(await readdir(sandbox)).some(name => name.startsWith("sync-test-")));
      assert.equal(await readFile(path.join(sandbox, root, "preserved"), "utf8"), "different work");
    } else {
      assert.deepEqual((await readdir(sandbox)).sort(), ["created", "fixture.mjs", "oos-test-existing"]);
    }
  });
}
