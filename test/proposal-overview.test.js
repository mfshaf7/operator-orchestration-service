import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProposalWorkflowService } from "../src/proposal-workflow/service.js";
import { defaultProposalState } from "../src/proposal-workflow/state.js";
import { journalReceipts } from "../src/proposal-workflow/overview.js";

const time = (id) => new Date(Date.UTC(2026, 0, 1) + id * 1000).toISOString();
const make = (id) => ({
  ideaId: "idea-" + id,
  recordRef: "openproject://work_packages/" + id,
  createdAt: time(id),
  updatedAt: time(id),
  title: id === 1 ? "End 🔍 a%_Ω" : "Review " + id,
  body: "private original prose",
  lockVersion: 1,
  status: "captured",
  source: { surface: "governance-operations-console" },
  workflowState: null,
  triageSummary: null,
  operatorDecisionNotes: null,
  deliveryRef: null,
});

function fixture(t, n = 302) {
  const root = mkdtempSync(path.join(tmpdir(), "proposal-overview-"));
  const file = path.join(root, "summary.db");
  const rows = Array.from({ length: n }, (_, i) => make(n - i));
  const calls = [];
  let clock = 1_000_000;
  const newest = () =>
    [...rows].sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || Number(b.ideaId.slice(5)) - Number(a.ideaId.slice(5)),
    );
  function page(records, { limit, offset }, kind) {
    calls.push(kind);
    return {
      items: records.slice((offset - 1) * limit, offset * limit),
      limit,
      offset,
      total: records.length,
    };
  }
  const client = {
    async probeIntakeSources({ proposalsOnly }) {
      assert.equal(proposalsOnly, true);
      const row = newest()[0];
      return {
        proposals: {
          total: rows.length,
          latest: row ? [Number(row.ideaId.slice(5)), row.lockVersion, row.updatedAt] : null,
        },
      };
    },
    async listIdeas(input) {
      return page(rows, input, "list");
    },
    async listIdeaChanges(input) {
      return page(newest(), input, "edits");
    },
    async getIntakeIdeas(ids) {
      return new Map(ids.map((id) => [id, rows.find((row) => row.ideaId === "idea-" + id)]));
    },
  };
  const open = (namespace) =>
    createProposalWorkflowService({
      openProjectClient: client,
      overview: { root, namespace, clock: () => clock },
    });
  let service = open("first-scope");
  t.after(() => {
    service.closeOverview();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    file,
    client,
    rows,
    calls,
    advance(ms) {
      clock += ms;
    },
    close() {
      service.closeOverview();
    },
    restart(scope = "first-scope") {
      service.closeOverview();
      service = open(scope);
    },
    list: (params = { view: "workspace" }, receipts) => service.getOverview(params, receipts),
  };
}

test("one authorized build covers simultaneous clients, later edits and changes in membership", async (t) => {
  const h = fixture(t);
  const [a, b] = await Promise.all([h.list(), h.list()]);
  assert.equal(a.revision, b.revision);
  assert.equal(a.counts.review, 302);
  assert.deepEqual(h.calls.splice(0), Array(4).fill("list"));
  h.advance(310_000);
  assert.equal((await h.list()).revision, a.revision);
  h.restart();
  assert.equal((await h.list()).revision, a.revision);
  assert.deepEqual(h.calls, []);
  assert.equal(statSync(h.file).mode & 0o077, 0);
  for (const term of ["private original prose", "first-scope"])
    assert.equal(readFileSync(h.file).includes(term), false);
  Object.assign(h.rows.at(-1), {
    updatedAt: time(400),
    lockVersion: 2,
    title: "Changed title",
    status: "parked",
  });
  const updated = await h.list();
  assert.deepEqual(h.calls.splice(0), ["edits"]);
  assert.equal(updated.counts.review, 301);
  await assert.rejects(h.list({ view: "moves", revision: a.revision }), { statusCode: 409 });
  h.rows.unshift(make(500));
  assert.equal((await h.list()).counts.review, 302);
  h.rows.splice(10, 1);
  assert.equal((await h.list()).total, 302);
  assert.ok(h.calls.includes("list"));
  h.advance(3600_001);
  assert.notEqual((await h.list()).revision, updated.revision);
});

test("a failed or changing source never returns a stale page or replaces the saved revision", async (t) => {
  const h = fixture(t);
  const original = await h.list();
  const probe = h.client.probeIntakeSources;
  h.client.probeIntakeSources = async () => {
    throw Object.assign(Error("denied"), { statusCode: 403 });
  };
  await assert.rejects(h.list({ view: "moves", revision: original.revision }), { statusCode: 403 });
  h.client.probeIntakeSources = probe;
  const restored = await h.list();
  assert.notEqual(restored.revision, original.revision);
  const changes = h.client.listIdeaChanges;
  h.rows.unshift(make(400));
  h.client.listIdeaChanges = async (input) => {
    const page = await changes(input);
    h.rows.unshift(make(401));
    return page;
  };
  await assert.rejects(h.list(), { statusCode: 409 });
  h.rows.splice(0, 2);
  h.restart();
  assert.equal((await h.list()).revision, restored.revision);
  h.restart("other-scope");
  const next = await h.list();
  assert.notEqual(next.revision, original.revision);
  h.close();
  writeFileSync(h.file, "interrupted");
  const recovered = await h.list();
  assert.notEqual(next.revision, recovered.revision);
  assert.equal(recovered.total, 302);
});

test("matching covers late titles, literal punctuation, Unicode, move labels and a changed first page", async (t) => {
  const h = fixture(t);
  const { revision } = await h.list();
  for (const query of ["%_Ω", "🔍", "end", "_", "a%_", "idea-1"]) {
    const { rows } = await h.list({ view: "moves", revision, query });
    assert.equal(rows[0].id, "idea-1");
  }
  const page = await h.list({
    view: "moves",
    revision,
    labels: "captured",
    query: "start triage",
    offset: "300",
  });
  assert.equal(page.rows.length, 2);
  const bad = [{ limit: "101" }, { query: "\0" }, { offset: "-1" }, { labels: "all" }, { status: "all" }];
  for (const params of bad)
    await assert.rejects(h.list({ view: "moves", revision, ...params }), { statusCode: 400 });
  h.rows.length = 0;
  const empty = await h.list();
  assert.equal(empty.total, 0);
  assert.equal(empty.examples.length, 0);
});

test("the handoff list excludes only the same route and recorded receipt under one journal revision", async (t) => {
  const h = fixture(t, 3);
  for (const row of h.rows) {
    const state = defaultProposalState(row.updatedAt);
    state.route = {
      target: "delivery",
      rationale: "Approved for delivery",
      source_custody: {
        classification: "existing-repo",
        repository_mode: "existing",
        repository_gate_state: "resolved",
        owner: "governance-operations-console",
        source_ref: "repo:governance-operations-console",
        rationale: "Existing source",
      },
    };
    state.handoff = {
      state: "applied",
      packet_ref: "proposal-packet:" + row.ideaId,
      target_record_ref: "openproject://work_packages/752",
      target_receipt_ref: "receipt:" + row.ideaId,
    };
    Object.assign(row, {
      workflowState: JSON.stringify(state),
      deliveryRef: state.handoff.target_record_ref,
      status: "implemented",
    });
  }
  const { revision } = await h.list();
  const journal = "sha256:" + "a".repeat(64);
  const service = {
    listVersion: async () => journal,
    list: async () => ({
      transitions: ["delivery", "prototype"].map((route, i) => ({
        projection: {
          route_id: "proposal-to-" + route,
          application: { receipt_ref: "receipt:idea-" + (i + 1) },
        },
      })),
      next_cursor: null,
    }),
  };
  const load = (v) => journalReceipts(service, "governance-operations-console", "test", v);
  const page = await h.list({ view: "handoffs", revision, target: "delivery", journal }, load);
  assert.equal(page.counts.delivery, 2);
  assert.deepEqual(
    page.rows.map((r) => r.id),
    ["idea-3", "idea-2"],
  );
  service.listVersion = async () => null;
  await assert.rejects(h.list({ view: "handoffs", revision, target: "delivery", journal }, load), {
    statusCode: 409,
    code: "proposal_journal_changed",
  });
});
