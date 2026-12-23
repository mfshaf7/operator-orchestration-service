import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIntakeReview } from "../src/delivery-ingress/intake-review.js";
import { HttpError } from "../src/errors.js";

const sender = { actor: "alex", callerId: "console", correlationId: "send" };
const reviewer = { ...sender, actor: "jo", correlationId: "decision" };
const query = (q) => new URLSearchParams(q);
const input = { id: "idea-123", version: "v1", private: "private input" };
function harness(t) {
  const root = mkdtempSync(join(tmpdir(), "intake-test-"));
  const state = { writes: 0, version: "v1" };
  const adapter = {
    async describe(i) {
      return {
        sourceId: i.id,
        version: i.version,
        title: "Customer notes " + i.id,
        summary: "Review the request.",
      };
    },
    async apply(i, begin) {
      if (i.version !== state.version) throw new HttpError(409, "stale", "changed");
      begin();
      if (!state.writes) state.writes++;
      if (state.wait) await state.wait;
      if (state.fail) throw new Error("connection lost");
      return { target: "openproject://work_packages/15", receipt: "trusted:15" };
    },
  };
  const services = [];
  const connect = () => {
    const service = createIntakeReview({ root, routes: { proposal: adapter, prototype: adapter } });
    services.push(service);
    return service;
  };
  t.after(() => {
    services.forEach((s) => s.close());
    rmSync(root, { recursive: true });
  });
  return { root, state, connect, api: connect() };
}

test("submitting is durable, bounded and exposes no private application or Epic", async (t) => {
  const { api, connect, root, state } = harness(t);
  const sent = await api.submit("proposal", input, sender);
  assert.equal(sent.status, "pending");
  assert.equal(sent.target_ref, null);
  assert.equal(sent.receipt_ref, null);
  assert.equal(statSync(join(root, "requests.sqlite")).mode & 0o077, 0);
  api.close();
  const restarted = connect();
  assert.deepEqual(await restarted.submit("proposal", input, sender), sent);
  const page = await restarted.list(query("view=pending&limit=25"), reviewer);
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].can_withdraw, false);
  assert.equal(JSON.stringify(page).includes("private input"), false);
  await assert.rejects(restarted.submit("proposal", { ...input, version: "v2" }, sender), { statusCode: 409 });
  await assert.rejects(restarted.list(query("limit=1000"), reviewer), { statusCode: 400 });
  assert.equal(state.writes, 0);
});

test("only sender can withdraw, decline needs reason and both keep the source and decision history", async (t) => {
  const { api, state } = harness(t);
  const { id } = await api.submit("proposal", input, sender);
  await assert.rejects(api.decide({ id, action: "withdraw" }, reviewer), { statusCode: 403 });
  for (const reason of [" ", "x".repeat(501), 42])
    await assert.rejects(api.decide({ id, action: "decline", reason }, reviewer), { statusCode: 400 });
  const declined = await api.decide({ id, action: "decline", reason: "Schedule changed" }, reviewer);
  assert.equal(declined.reviewer, "jo");
  await assert.rejects(api.decide({ id: [id], action: "accept" }, sender), { statusCode: 400 });
  await assert.rejects(api.submit("proposal", input, sender, "00000000-0000-4000-8000-000000000091"), {
    statusCode: 409,
  });
  assert.deepEqual(await api.list(query("view=counts"), sender), { view: "counts", counts: {} });
  assert.equal(declined.reason, "Schedule changed");
  await assert.rejects(api.decide({ id, action: "accept" }, sender), { statusCode: 409 });
  assert.equal((await api.submit("proposal", input, sender)).status, "declined");
  const next = await api.submit("proposal", input, sender, id);
  assert.notEqual(next.id, id);
  const command = { id: next.id, action: "withdraw" };
  const closed = await api.decide(command, sender);
  assert.equal(closed.status, "withdrawn");
  assert.deepEqual(await api.decide(command, sender), closed);
  assert.equal((await api.list(query("view=decided"), sender)).total, 2);
  assert.equal((await api.list(query("source=proposal:idea-123"), sender)).request.id, next.id);
  assert.equal(state.writes, 0);
});

test("one decision survives a lost acknowledgement, restart and concurrent conflicting actions", async (t) => {
  const { api, connect, state } = harness(t);
  const { id } = await api.submit("prototype", { ...input, id: "sample" }, sender);
  const decision = { id, action: "accept" };
  state.version = "v2";
  await assert.rejects(api.decide(decision, reviewer), { code: "stale" });
  assert.equal((await api.list(query(""), sender)).rows[0].status, "pending");
  state.version = "v1";
  const { promise, resolve } = Promise.withResolvers();
  state.wait = promise;
  state.fail = true;
  const first = api.decide(decision, reviewer);
  await new Promise((r) => setImmediate(r));
  const other = connect();
  assert.equal((await other.list(query(""), sender)).rows[0].status, "applying");
  await assert.rejects(other.decide({ id, action: "withdraw" }, sender), { statusCode: 409 });
  resolve();
  await assert.rejects(first, /connection lost/);
  api.close();
  await assert.rejects(other.decide({ id, action: "decline", reason: "Changed" }, reviewer), { statusCode: 409 });
  state.fail = false;
  const accepted = await other.decide(decision, reviewer);
  assert.equal(accepted.target_ref, "openproject://work_packages/15");
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await other.decide(decision, reviewer), accepted);
  assert.equal(state.writes, 1);
  assert.equal((await other.list(query(""), sender)).total, 0);
});

test("search and page size apply to the queue without exposing closed rows", async (t) => {
  const { api } = harness(t);
  for (let i = 1; i <= 26; i++) await api.submit("proposal", { ...input, id: "idea-" + i }, sender);
  assert.equal((await api.list(query("offset=25"), sender)).rows[0].source_id, "idea-26");
  assert.equal((await api.list(query("limit=50"), sender)).rows.length, 26);
  assert.equal((await api.list(query("q=NOTES+idea-26"), sender)).total, 1);
});
