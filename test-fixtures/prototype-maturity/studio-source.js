import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";

export const prototypeId = "conformance-example";

// The CI input may be detached and have only a remote-tracking main ref.
export async function isolatedStudio(t, source) {
  const dir = await mkdtemp(path.join(tmpdir(), "oos-studio-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args],
    { encoding: "utf8", stdio: "pipe" }).trim();
  const base = git(source, "rev-parse", "refs/remotes/origin/main");
  const repo = path.join(dir, "studio");
  git(dir, "clone", "--shared", "--no-checkout", "--template=", source, repo);
  git(repo, "checkout", "-B", "main", base);
  git(repo, "config", "user.name", "Studio test");
  git(repo, "config", "user.email", "studio-test@example.invalid");
  const revision = await seedStudioExample(repo, git);
  return { repo, revision, git: (...args) => git(repo, ...args) };
}

// Call only on a disposable Studio clone.
// Use the current registry and owner code without depending on any real project's state.
export async function seedStudioExample(repo, git, lifecycle = "exploring") {
  const file = path.join(repo, "prototypes.yaml");
  const registry = parse(await readFile(file, "utf8"), { uniqueKeys: true });
  assert.equal(registry.prototypes.some(row => row.id === prototypeId), false);
  const docs = `docs/prototypes/${prototypeId}`;
  const landing = `records/prototype-landings/${prototypeId}`;
  const ref = `record://prototype-landings/${prototypeId}`;
  const name = "Conformance example";
  const objective = "Exercise a prototype from an isolated checkout.";
  const paths = {
    brief: `${docs}/brief.md`, backlog: `${docs}/backlog.md`,
    design_profile: `${docs}/design-profile.md`, change_log: `${docs}/change-log.md`,
    decision_log: `${docs}/decision-log.md`,
  };
  const item = {
    id: prototypeId, name, objective, lifecycle, project_phase: "incubating",
    owner: "Workspace Prototype Studio", visibility_tier: "private-internal",
    data_mode: "synthetic", mutation_boundary: "none", paths, landing_record_ref: ref,
    linked_records: [{ role: "landing-record", ref, system: "prototype-studio",
      level: "record", label: "Prototype Landing source record" }],
  };
  if (lifecycle === "baseline-approved") {
    item.design_baseline_ref = `record://design-baselines/${prototypeId}`;
    item.delivery_packet_ref = `record://delivery-packets/${prototypeId}`;
  }
  registry.prototypes.push(item);
  await mkdir(path.join(repo, docs));
  await mkdir(path.join(repo, landing));
  for (const [kind, target] of Object.entries(paths)) {
    await writeFile(path.join(repo, target), `# ${name} — ${kind}\n\n${objective}\n`);
  }
  const setup = { data_mode: item.data_mode, mutation_boundary: item.mutation_boundary, preview_mode: "static" };
  const source = { ref: `repo://workspace-prototype-studio/${paths.brief}` };
  const entry = JSON.stringify({ name, objective, setup, source });
  await writeFile(path.join(repo, landing, "record.json"), JSON.stringify({
    project_phase: item.project_phase, next_action: "candidate-promotion", setup, source,
    entry_ref: {
      id: `prototype-entry:direct:${prototypeId}`,
      digest: `sha256:${createHash("sha256").update(entry).digest("hex")}`,
    },
    id: `prototype:${prototypeId}`, name, objective, lifecycle: "exploring",
  }));
  await writeFile(file, stringify(registry));
  git(repo, "add", "--", "prototypes.yaml", docs, landing);
  git(repo, "commit", "-m", "Prepare isolated Studio example");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  return git(repo, "rev-parse", "main");
}
