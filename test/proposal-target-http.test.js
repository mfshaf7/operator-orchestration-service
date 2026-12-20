import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const caller = "governance-operations-console";
const config = () => loadConfig({ CALLER_ALLOWED_IDS: caller, CALLER_AUTH_SECRETS_JSON: JSON.stringify({ [caller]: "test-secret" }) });
async function invoke(app, { url = "/v1/proposal-target-applications", method = "POST", body = "{}", secret = "test-secret", accept = "application/json" } = {}) {
  const request = Readable.from([Buffer.from(body)]);
  Object.assign(request, { url, method, headers: { accept, "x-oos-caller-id": caller, "x-oos-caller-secret": secret } });
  let code; let output = "";
  await app(request, { writeHead(value) { code = value; }, end(value) { output += value ?? ""; } });
  return { code, body: JSON.parse(output) };
}

test("Proposal target application exposes bounded prepare, submit, read, continue and cancel APIs", async () => {
  const calls = [];
  const service = {
    prepare: async (value) => { calls.push(value); return { canonical_mutation: false }; },
    submit: async (value) => { calls.push(value); return { status: "accepted" }; },
    project: async (id, options) => { calls.push({ id, ...options }); return { status: "accepted", revision: 1, history: [{ at: "2026-10-04T18:00:00Z" }] }; },
    advance: async (value) => { calls.push(value); return { status: "review-required" }; },
  };
  const app = createApp({ config: config(), proposalTargetApplicationService: service });
  assert.equal((await invoke(app, { url: "/v1/proposal-target-applications/preparations", body: '{"proposal_id":"idea-851","prototype_id":"prototype:sample"}' })).code, 200);
  assert.equal((await invoke(app)).code, 202);
  assert.equal((await invoke(app, { url: "/v1/proposal-target-applications/proposal-prototype-application%3Asample%3A1", method: "GET", body: "" })).code, 200);
  for (const action of ["continue", "cancel"]) assert.equal((await invoke(app, { url: `/v1/proposal-target-applications/proposal-prototype-application%3Asample%3A1/${action}` })).code, 200);
  assert.ok(calls.every((call) => call.callerId === caller));
  assert.equal(calls[4].action, "cancel");
  assert.equal((await invoke(app, { url: "/v1/proposal-target-applications/test/cancel", body: '{"force":true}' })).code, 400);
});

test("Proposal target application denies inactive runtime and wrong credentials", async () => {
  assert.equal((await invoke(createApp({ config: config() }))).code, 503);
  assert.equal((await invoke(createApp({ config: config(), proposalTargetApplicationService: { submit() { throw new Error("must not execute"); } } }), { secret: "wrong" })).code, 401);
});

test("only the explicit Proposal check requests a verified absence", async () => {
  const seen = [];
  const app = createApp({ config: config(), proposalTargetApplicationService: {
    async project(id, options) {
      seen.push([id, options]);
      return { status: "not-started", application_id: id, proposal_id: "idea-851" };
    },
  }});
  const id = "proposal-prototype-application:proposal-851:851";
  const get = (query, secret) => invoke(app, { method: "GET", url: "/v1/proposal-target-applications/" + encodeURIComponent(id) + query, secret });
  assert.equal((await get("?check=proposal", "wrong")).code, 401);
  for (const suffix of ["?check=all", "?check=proposal&check=proposal", "?caller=other"]) {
    assert.equal((await get(suffix)).code, 400);
  }
  const result = await get("?check=proposal");
  assert.equal(result.code, 200);
  assert.equal(result.body.status, "not-started");
  assert.deepEqual(seen, [[id, {callerId:caller, checkProposal:true}]]);
});

test("the first recorded handoff follows the verified empty result on the same Console stream", async () => {
  const id = "proposal-prototype-application:proposal-851:851";
  const empty = {status:"not-started", application_id:id, proposal_id:"idea-851"};
  const first = {status:"accepted", application_id:id, proposal_id:"idea-851", revision:1, history:[{at:new Date().toISOString()}]};
  let state = empty;
  const app = createApp({config:config(), proposalTargetApplicationService:{project:async()=>state}});
  const read = () => invoke(app,{method:"GET",url:"/v1/proposal-target-applications/"+encodeURIComponent(id)+"?check=proposal",
    accept:"application/vnd.mfshaf7.console-source-projection+json; version=1"});
  const before = await read();
  assert.equal(before.code,200);
  assert.equal(before.body.revision.event_sequence,0);
  state = first;
  const after = await read();
  assert.equal(after.code,200);
  assert.deepEqual(after.body.binding,before.body.binding);
  assert.equal(after.body.revision.event_sequence,1);
  assert.equal(after.body.projection.status,"accepted");
});
