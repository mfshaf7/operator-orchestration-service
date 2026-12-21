import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createRepositoryCustodyStore } from "../src/repository-custody/store.js";
import { custodyRequest, provisionRequest } from "../test-fixtures/repository-custody.js";

test("custody pages survive store reconstruction and reject invalid cursors and corrupt records", () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-custody-pages-"));
  try {
    const store = createRepositoryCustodyStore({ root });
    const ids = ["page-a", "page-b", "page-c"].map((id) => `repository-custody-request:${id}`);
    for (const request_id of ids) {
      store.put({ request: custodyRequest({ request_id }), retryable: false, status: "denied" });
    }
    const restored = createRepositoryCustodyStore({ root });
    const first = restored.list({ limit: 2 });
    const second = restored.list({ cursor: first.next_cursor, limit: 2 });
    assert.equal(first.records.length, 2);
    assert.equal(second.records.length, 1);
    assert.equal(second.next_cursor, null);
    assert.deepEqual(new Set([...first.records, ...second.records].map((r) => r.request.request_id)), new Set(ids));
    for (const options of [{ cursor: "../records" }, { limit: 0 }, { limit: 26 }]) {
      assert.throws(() => restored.list(options), (error) => error.code === "repository_custody_page_invalid");
    }
    const name = readdirSync(path.join(root, "records"))[0];
    writeFileSync(path.join(root, "records", name), "broken");
    assert.throws(() => restored.list(), (error) => error.code === "repository_custody_state_corrupt");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("repository custody store binds request identity and rejects corrupt state", () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-custody-store-"));
  const store = createRepositoryCustodyStore({ root });
  const request = custodyRequest();
  const record = { request, retryable: false, status: "denied" };
  try {
    assert.equal(store.put(record), record);
    assert.deepEqual(store.get(request.request_id), record);

    const changed = custodyRequest({
      requested_custody: {
        workspace_owner_ref: "repo:another-owner",
        custody_kind: "dedicated-owner-repo",
      },
    });
    assert.throws(
      () => store.put({ request: changed, retryable: false, status: "denied" }),
      (error) => error.code === "repository_custody_idempotency_conflict",
    );

    const [recordName] = readdirSync(path.join(root, "records"));
    writeFileSync(path.join(root, "records", recordName), "not-json\n");
    assert.throws(
      () => store.get(request.request_id),
      (error) => error.code === "repository_custody_state_corrupt",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("repository custody store removes abandoned locks and preserves live locks", () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-custody-lock-"));
  const request = custodyRequest();
  const key = createHash("sha256").update(request.request_id).digest("hex");
  const lockRoot = path.join(root, "locks");
  const lockPath = path.join(lockRoot, `${key}.lock`);
  const store = createRepositoryCustodyStore({ root });
  try {
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999999999, token: "stale" })}\n`);
    assert.equal(store.put({ request, retryable: false, status: "denied" }).status, "denied");

    const second = custodyRequest({ request_id: "repository-custody-request:link-example-002" });
    const secondKey = createHash("sha256").update(second.request_id).digest("hex");
    const secondLock = path.join(lockRoot, `${secondKey}.lock`);
    mkdirSync(lockRoot, { recursive: true });
    writeFileSync(secondLock, `${JSON.stringify({ pid: process.pid, token: "live" })}\n`);
    assert.throws(
      () => store.put({ request: second, retryable: false, status: "denied" }),
      (error) => error.code === "repository_custody_state_busy",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("repository custody transaction replaces applying state with terminal state", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-custody-transaction-"));
  const store = createRepositoryCustodyStore({ root });
  const request = provisionRequest();
  try {
    await store.transact(request.request_id, async ({ current, put }) => {
      assert.equal(current, null);
      put({ request, retryable: false, status: "applying" });
      put(
        { request, retryable: false, status: "succeeded" },
        { replaceMutable: true },
      );
    });
    assert.equal(store.get(request.request_id).status, "succeeded");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("repository custody transaction holds one request lock across asynchronous provider work", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-custody-serial-"));
  const store = createRepositoryCustodyStore({ root });
  const request = provisionRequest();
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let acquired;
  const entered = new Promise((resolve) => { acquired = resolve; });
  try {
    const first = store.transact(request.request_id, async () => {
      acquired();
      await blocked;
    });
    await entered;
    assert.throws(
      () => store.transact(request.request_id, async () => {}),
      (error) => error.code === "repository_custody_state_busy",
    );
    release();
    await first;
    await store.transact(request.request_id, async () => {});
  } finally {
    release?.();
    rmSync(root, { force: true, recursive: true });
  }
});

test("repository register pages survive more than 250 requests and preserve independent scoped history", () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-register-"));
  try {
    const store = createRepositoryCustodyStore({root});
    for (let i = 1; i <= 280; i++) {
      const request = custodyRequest({request_id:`repository-custody-request:register-${i}`,
        target:{provider:"github",provider_host:"github.com",owner:"example",name:`source-${i}`,provider_repository_id:String(i)},
        correlation:{correlation_id:i<=2?"repo-request://proposal/idea-7":"standalone",causation_id:null}});
      store.put({request,status:"succeeded",retryable:false,receipt:{completed_at:"2026-11-05T00:00:00Z"}});
    }
    // Another success for the same immutable repository is history, not another row.
    const original = store.list({view:"register",providerRepositoryId:"1"}).records[0];
    store.put({...original,request:{...original.request,request_id:"repository-custody-request:new-link",request_digest:"new"},
      receipt:{completed_at:"2026-11-05T01:00:00Z"}});
    const all=[];let cursor=null;
    do {const page=store.list({view:"register",cursor});assert.ok(page.records.length<=25);all.push(...page.records);cursor=page.next_cursor;}while(cursor);
    assert.equal(all.length,280);assert.equal(new Set(all.map(r=>r.request.target.provider_repository_id)).size,280);
    assert.equal(store.list({view:"register",providerRepositoryId:"1"}).records[0].request.request_id,"repository-custody-request:new-link");
    assert.equal(store.list({providerRepositoryId:"1"}).records.length,2);
    assert.equal(store.list({proposalId:"idea-7"}).records.length,3);
    const scoped=store.list({proposalId:"idea-7",limit:1});
    assert.throws(()=>store.list({proposalId:"idea-8",cursor:scoped.next_cursor}),{code:"repository_custody_page_invalid"});
    assert.throws(()=>store.list({view:"unknown"}),{code:"repository_custody_page_invalid"});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("repository read metadata is reconstructed and invalidated after another writer or corruption", () => {
  const root=mkdtempSync(path.join(tmpdir(),"oos-repository-index-"));
  try{
    const reader=createRepositoryCustodyStore({root}),writer=createRepositoryCustodyStore({root});
    const request=custodyRequest();
    writer.put({request,status:"applying",retryable:false});
    assert.equal(reader.list({view:"register"}).records.length,0);
    writer.put({request,status:"succeeded",retryable:false},{replaceMutable:true});
    assert.equal(reader.list({view:"register"}).records.length,1);
    assert.equal(createRepositoryCustodyStore({root}).list({view:"register"}).records.length,1);
    const name=readdirSync(path.join(root,"records"))[0];writeFileSync(path.join(root,"records",name),"corrupt");
    assert.throws(()=>reader.list({view:"register"}),{code:"repository_custody_state_corrupt"});
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("restarts reuse only verified metadata and recover without trusting a damaged snapshot", t => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-custody-restart-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const open = () => createRepositoryCustodyStore({root});
  const store = open();
  for (let i = 1; i <= 45; i++) {
    const request = custodyRequest({request_id: "repository-custody-request:restore-" + i,
      target: {provider:"github",provider_host:"github.com",owner:"example", name:"source-" + i,provider_repository_id:String(i)}});
    store.put({request,status:"succeeded",private_content:"private body"});
  }
  const first = store.list({view:"register"});
  const file = path.join(root,"register-index-v1.json");
  assert.equal(statSync(file).mode & 0o777,0o600);
  const prior = readFileSync(file,"utf8");
  assert.ok(!prior.includes("private body"));
  const version = statSync(file,{bigint:true}).ino;
  assert.deepEqual(open().list({view:"register"}),first);
  assert.equal(statSync(file,{bigint:true}).ino,version);
  const damaged = JSON.parse(prior);
  damaged.entries[0].status="failed";
  for (const data of [JSON.stringify(damaged),"{"]) {
    writeFileSync(file,data);
    assert.deepEqual(open().list({view:"register"}),first);
    assert.notEqual(readFileSync(file,"utf8"),data);
  }
  const id = store.list({view:"register",cursor:first.next_cursor}).records[0].request.request_id;
  const original = path.join(root,"records",createHash("sha256").update(id).digest("hex")+".json");
  writeFileSync(original,"corrupt");
  assert.throws(()=>open().list({view:"register"}),{code:"repository_custody_state_corrupt"});
  rmSync(original);
  open().list({view:"register"});
  assert.equal(JSON.parse(readFileSync(file,"utf8")).entries.length,44);
  rmSync(file);
  mkdirSync(file);
  assert.equal(open().list({view:"register"}).records.length,25);
});

test("provider history pages advance in event order across ties and store restarts", () => {
  const root = mkdtempSync(path.join(tmpdir(), "oos-repository-history-"));
  try {
    const store = createRepositoryCustodyStore({root});
    const selection = {providerRepositoryId: "17"};
    const ids = [];
    for (let n = 54; n >= 0; n--) {
      const request = custodyRequest({request_id: "repository-custody-request:history-" + (99 - n),
        target:{provider:"github",provider_host:"github.com",owner:"example",name:"project",provider_repository_id:"17"}});
      const digest = "sha256:" + String(n).padStart(64, "0");
      ids.unshift(digest);
      store.put({request, status:"succeeded", retryable:false, receipt_ref:{digest},
        receipt:{completed_at:new Date(Date.UTC(2026,10,5,1,Math.floor(n / 2))).toISOString()}});
    }
    const first = store.list(selection);
    const second = createRepositoryCustodyStore({root}).list({...selection,cursor:first.next_cursor});
    const last = store.list({...selection,cursor:second.next_cursor});
    assert.deepEqual([first,second,last].map(p => p.records.length),[25,25,5]);
    assert.equal(last.next_cursor,null);
    assert.deepEqual([first,second,last].flatMap(p => p.records.map(r => r.receipt_ref.digest)),ids);
    assert.throws(() => store.list({...selection,view:"register",cursor:first.next_cursor}),{code:"repository_custody_page_invalid"});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("a projected register entry is reused only with unchanged bytes and the same reader", (t) => {
  const root=mkdtempSync(path.join(tmpdir(),"oos-verified-rows-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=createRepositoryCustodyStore({root});
  const request=custodyRequest();
  const success={request,status:"succeeded",retryable:false,receipt:{completed_at:"2026-11-05T00:00:00Z"}};
  store.put(success);
  let checks=0;
  const project=value=>{checks++;return {name:value.request.target.name};};
  const list=fn=>store.list({view:"register"},fn).records[0];
  const first=list(project);
  first.name="caller change";
  assert.equal(list(project).name,request.target.name);
  assert.equal(checks,1);
  assert.deepEqual(list(),success);
  const file=path.join(root,"records",readdirSync(path.join(root,"records"))[0]);
  writeFileSync(file,JSON.stringify(success));
  assert.equal(list(project).name,request.target.name);
  assert.equal(checks,2);
  assert.deepEqual(list(()=>({other:true})),{other:true});
  const oversized=()=>{checks++;return {name:"x".repeat(2000)};};
  for(let read=0;read<2;read++)assert.equal(list(oversized).name.length,2000);
  assert.equal(checks,4);
  rmSync(file);
  assert.equal(list(project),undefined);
  store.put(success);
  assert.equal(list(project).name,request.target.name);
  assert.equal(checks,5);
});
