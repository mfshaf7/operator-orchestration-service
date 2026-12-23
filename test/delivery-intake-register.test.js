import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDeliveryHistoryReader } from "../src/delivery-history-reader.js";
import { encodePrototypeDeliveryTargetMarker } from "../src/delivery-ingress/prototype-adapter.js";
import { createOpenProjectClient } from "../src/openproject-client.js";

function rehearsal(t, size = 45) {
  const root = mkdtempSync(path.join(tmpdir(), "intake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ref = id => "openproject://work_packages/" + id;
  const state = { root, version: 1, pages: 0, reads: 0, probes: 0, now: Date.now(), denied: false };
  const targets = Array.from({length:size}, (_,i) => ({
    recordId:i+1, recordRef:ref(i+1), title:"Retained source " + (i+1), description:"",
    originIdeaRef:"idea-" + (i+1), status:"done", ownerRepo:i<10?"alpha":"beta",
  }));
  const custody = { owner:"alpha", repository_gate_state:"not-required", classification:"non-source-work", rationale:"private reasoning" };
  const deps = { clock: () => new Date(state.now),
    intakeOptions: { root, namespace:"test token", async probe() {
      state.probes++;
      if (state.denied) throw Object.assign(Error("private"),{statusCode:403});
      return { delivery:{ total: targets.length, version:state.version }, proposals:{total:size} };
    } },
    prototypeDeliveryApplicationService: {
      listTargets: () => targets,
      async listTargetPage({page, limit, scope, recordId}) {
        state.pages++;
        const rows = recordId ? targets.filter(row=>row.recordId===recordId) : targets.slice((page-1)*limit,page*limit);
        return {scope, targets:rows, page:{number:page, total:targets.length,has_more:!recordId && page*limit<targets.length}};
      },
      async readTarget({recordId}) {
        return {target:targets[recordId-1],source_kind:"prototype",application:{
          ingress_id:"prototype-"+recordId,source:{record_ref:"record://prototypes/entry-"+recordId,packet_ref:"packet:test",custody,baseline_ref:"base:test"},
          target:{record_ref:ref(recordId),owner_repo:"alpha"}, operator_decision:{ operator_id:"operator" },
          receipt:{receipt_ref:"receipt:prototype",custody:{uri:"private:proof"}}
        }};
      },
    },
    proposalWorkflowService: { async getProjection({proposalId}) {
      state.reads++;
      const id=Number(proposalId.slice(5));
      if (state.fail) throw Object.assign(Error("private"),{statusCode:state.fail});
      return {record_ref:ref(id),route:{target:"delivery",source_custody:custody},
        handoff:{state:id<=8 || id>size?"applied":"pending",packet_ref:"packet:"+id,target_record_ref:ref(id),target_receipt_ref:"receipt:"+id}};
    }},
  };
  const restart = () => state.reader = createDeliveryHistoryReader(deps);
  restart();
  const read = (options={},callerId="console") => state.reader.readRegister({callerId,query:new URLSearchParams(options)});
  return Object.assign(state, { targets, deps, read, restart, file:()=>path.join(root,readdirSync(root)[0]) });
}

test("one revision supplies both cards, pagination, deep lookup, text, workspace and status filters",async t=>{
  const s=rehearsal(t);
  const first=await s.read();
  assert.deepEqual(first.counts,{consumed:8,unverified:37});
  assert.equal(first.total,45);
  assert.equal(first.rows.length,25);
  const second=await s.read({cursor:first.next_cursor});
  assert.equal(second.rows.length,20);
  assert.equal(second.next_cursor,null);
  assert.equal(new Set([...first.rows,...second.rows].map(r=>r.delivery_id)).size,45);
  assert.equal((await s.read({q:"Epic #45"})).rows[0].status,"unverified");
  assert.equal((await s.read({q:"source 45"})).rows[0].delivery_id,"delivery-45");
  assert.equal((await s.read({q:"packet:8"})).rows[0].receipt_ref,"receipt:8");
  assert.equal((await s.read({status:"unverified"})).total,37);
  assert.deepEqual((await s.read({owner:"alpha",status:"consumed"})).counts,{consumed:8,unverified:2});
  assert.equal((await s.read({owner:"beta",status:"consumed"})).total,0);
  assert.equal(s.reads,45);
  assert.equal(s.pages,1);
  await assert.rejects(s.read({limit:50,cursor:first.next_cursor}),{statusCode:409});
  await assert.rejects(s.read({status:"consumed",cursor:first.next_cursor}),{statusCode:409});
  for (const query of [{limit:10},{scope:"operating"},{cursor:"bogus"},"q=a&q=b"]) await assert.rejects(s.read(query),{statusCode:400});
  assert.doesNotMatch(readFileSync(s.file(),"utf8"),/private reasoning|test token|description|operator_id/);
});

test("restart reuses verified data, damage rebuilds and denial drops derived rows",async t=>{
  const s=rehearsal(t);
  const first=await s.read();
  s.restart();
  assert.deepEqual(await s.read(),first);
  assert.equal(s.pages,1);
  writeFileSync(s.file(),"{");
  s.restart();
  assert.deepEqual(await s.read(),first);
  assert.equal(s.pages,2);
  s.denied=true;
  await assert.rejects(s.read(),{statusCode:403});
  assert.deepEqual(readdirSync(s.root),[]);
  s.denied=false;
  s.fail=503;
  await assert.rejects(s.read(),{statusCode:503});
  assert.deepEqual(readdirSync(s.root),[]);
  s.fail=403;
  await assert.rejects(s.reader.readIntake({deliveryId:"delivery-1"}),{statusCode:403});
  s.fail=null;
  await s.read();
  const pages=s.pages;
  s.now+=300001;
  await s.read();
  await s.read({},"other");
  assert.equal(s.pages,pages+2);
});
test("new Proposal and Prototype handoffs invalidate old cursors and preserve original receipts",async t=>{
  const s=rehearsal(t);
  const first=await s.read();
  const marker=encodePrototypeDeliveryTargetMarker({schema_version:1,application_id:"application:test",ingress_id:"ingress:test",source_record_ref:"record:test",source_record_version:"v1",packet_ref:"packet:test",packet_digest:"sha256:test",baseline_ref:"baseline:test",operator_decision:{decision:"apply",operator_id:"reader",decision_ref:"decision:test"},readiness_receipt_ref:{uri:"receipt:test",digest:"sha256:test"}});
  for (const id of [46,47]) {
    s.targets.push({...s.targets[0],recordId:id,recordRef:"openproject://work_packages/"+id,originIdeaRef:"idea-"+id,description:id===47?marker:""});
    s.reader.invalidateIntake();
    const result=await s.read({q:"#"+id});
    const exact=await s.reader.readIntake({deliveryId:"delivery-"+id});
    assert.equal(result.rows[0].receipt_ref,id===46?"receipt:46":"receipt:prototype");
    assert.equal(exact.sources[0].receipt_ref,result.rows[0].receipt_ref);
  }
  await assert.rejects(s.read({cursor:first.next_cursor}),{statusCode:409});
  assert.deepEqual((await s.read()).counts,{consumed:10,unverified:37});
  const onlyPrototype = await s.read({origin:"prototype"});
  assert.deepEqual(onlyPrototype.counts,{consumed:1,unverified:0});
  assert.equal(onlyPrototype.handoff_total,47);
  assert.equal((await s.read({q:"record://prototypes/entry-47"})).rows[0].delivery_id,"delivery-47");
  assert.equal((await s.read({q:"record://prototypes/entry-4"})).total,0);
  assert.equal((await s.read({q:"entry-4"})).total,1);
  assert.equal((await s.read({origin:"proposal", q:"#47"})).total,0);
});
test("concurrent operators share work only within a caller, no scan on later pages",async t=>{
  const s=rehearsal(t,1000);
  await Promise.all(Array.from({length:10},()=>s.read()));
  assert.equal(s.pages,20);
  for (const limit of [25,50,100]) {
    const first=await s.read({limit});
    const next=await s.read({limit,cursor:first.next_cursor});
    assert.equal(next.rows.length,limit);
    assert.equal(next.offset,limit);
  }
  assert.equal(s.pages,20);
  assert.equal(s.reads,1000);
  s.version++;
  s.targets[0].title="Renamed";
  assert.equal((await s.read()).rows[0].title,"Renamed");
});
test("fence changing or incomplete evidence and reject a pending read after invalidation",async t=>{
  const s=rehearsal(t);
  const pending=s.read();
  s.reader.invalidateIntake();
  await assert.rejects(pending,{statusCode:409});
  s.targets[2].recordId=2;
  await assert.rejects(s.read(),{statusCode:503});
  assert.deepEqual(readdirSync(s.root),[]);
  s.targets[2].recordId=3;
  const probe=s.deps.intakeOptions.probe;
  s.deps.intakeOptions.probe=()=>{s.version++;return probe();};
  s.restart();
  await assert.rejects(s.read(),{statusCode:409});
  assert.deepEqual(readdirSync(s.root),[]);
});
test("both configured projects must allow a one-row revision probe",async()=>{
  const config={baseUrl:"http://example.test",apiToken:"test",deliveryProjectIdentifier:"delivery",projectIdentifier:"proposals",ideaTypeId:2,deliveryTopLevelTypeId:8};
  let denied=false;
  const client=createOpenProjectClient({config,requestImpl:async url=>{
    const {searchParams:q,pathname}=new URL(url);
    const delivery=pathname.includes("/delivery/");
    if (!delivery && denied) return Response.json({}, {status:403});
    assert.equal(q.get("pageSize"),"1");
    assert.deepEqual(JSON.parse(q.get("sortBy")),[["updatedAt","desc"],["id","desc"]]);
    const type=delivery?8:2;
    if (q.has("select")) assert.equal(q.get("select"),"total,count,offset,pageSize,elements/id,elements/type");
    assert.deepEqual(JSON.parse(q.get("filters")),[{type:{operator:"=",values:[String(type)]}}]);
    return Response.json({total:10,offset:1,pageSize:1,count:1,_embedded:{elements:[{id:3,lockVersion:2,updatedAt:"2026-12-13T00:00:00Z",_links:{type:{href:"/api/v3/types/"+type}}}]}});
  }});
  assert.equal((await client.probeIntakeSources()).delivery.total,10);
  assert.deepEqual((await client.probeIntakeSources({compact:true})).delivery.latest,[3]);
  denied=true;
  await assert.rejects(client.probeIntakeSources({compact:true}),{statusCode:403});
});

test("a newer exact receipt invalidates the register even if the project hints are unchanged",async t=>{
  const s=rehearsal(t);
  await s.read();
  const owner=s.deps.proposalWorkflowService;
  const original=owner.getProjection;
  owner.getProjection=async request=>{
    const projection=await original(request);
    projection.handoff.target_receipt_ref="receipt:replacement";
    return projection;
  };
  const exact=await s.reader.readIntake({callerId:"console",deliveryId:"delivery-1"});
  assert.equal(exact.sources[0].receipt_ref,"receipt:replacement");
  assert.equal((await s.read()).rows[0].receipt_ref,"receipt:replacement");
  assert.equal(s.pages,3);
  s.deps.prototypeDeliveryApplicationService.listTargetPage=async()=>{throw Object.assign(Error("private"),{statusCode:403});};
  await assert.rejects(s.reader.readIntake({callerId:"console",deliveryId:"delivery-1"}), {statusCode:403});
  await assert.rejects(s.read(),{statusCode:403});
});

test("a Proposal batch is one typed project read and cannot introduce missing, foreign or duplicate rows",async()=>{
  const config={baseUrl:"http://example.test",apiToken:"test",projectIdentifier:"proposals",ideaTypeId:2};
  const row={id:17,lockVersion:4,description:{raw:""},subject:"A note",_links:{project:{href:"/api/v3/projects/3"},type:{href:"/api/v3/types/2"}}};
  let items=[row], count=0, incomplete=false;
  const client=createOpenProjectClient({config,requestImpl:async url=>{
    const {pathname,searchParams}=new URL(url);
    if(pathname==="/api/v3/projects/proposals")return Response.json({id:3});
    count++;
    assert.equal(pathname,"/api/v3/projects/proposals/work_packages");
    assert.deepEqual(JSON.parse(searchParams.get("filters")),[{type:{operator:"=",values:["2"]}},{id:{operator:"=",values:["17","18"]}}]);
    return Response.json({offset:1,count:items.length,total:items.length+Number(incomplete),_embedded:{elements:items}});
  }});
  const result=await client.getIntakeIdeas([17,18]);
  assert.equal(result.get(17).ideaId,"idea-17");
  assert.equal(result.has(18),false);
  assert.equal(count,1);
  for (items of [[row,row],[{...row,id:19}],[{...row,_links:{...row._links,project:{href:"/api/v3/projects/4"}}}]]){
    await assert.rejects(client.getIntakeIdeas([17,18]),{statusCode:502});
  }
  items=[row];incomplete=true;
  await assert.rejects(client.getIntakeIdeas([17,18]),{statusCode:502});
  await assert.rejects(client.getIntakeIdeas(Array(51).fill(1)),TypeError);
});

test("small reads check both scopes, recheck edits to the same head and detect a new head immediately",async t=>{
  const s=rehearsal(t);
  const calls=[];
  let newest=8;
  s.deps.intakeOptions.probe=async ({compact=false}={})=>{
    calls.push(compact);
    return { delivery:{total:45,latest:compact?[newest]:[newest,s.version]},proposals:{total:45,latest:null} };
  };
  s.restart();
  await s.read();
  await s.read();
  assert.deepEqual(calls,[false,false,true]);
  s.version++;
  s.now+=30000;
  await s.read();
  assert.equal(s.pages,2);
  newest++;
  await s.read();
  assert.equal(s.pages,3);
  assert.deepEqual(calls.slice(-3),[true,false,false]);
});

test("an exact change to custody or a removed unverified link retires the old row", async t => {
  const s = rehearsal(t);
  const first = await s.read();
  assert.equal(first.rows[0].owner, "alpha");
  const owner = s.deps.proposalWorkflowService;
  const original = owner.getProjection;
  owner.getProjection = async request => {
    const projection = await original(request);
    if (request.proposalId === "idea-1") {
      projection.route.source_custody = { ...projection.route.source_custody, owner: "beta" };
    }
    return projection;
  };
  await s.reader.readIntake({ callerId: "console", deliveryId: "delivery-1" });
  assert.equal((await s.read()).rows[0].owner, "beta");
  const inspect = () => s.reader.readIntake({ callerId: "console", deliveryId: "delivery-10" });
  assert.equal((await inspect()).issues.length, 1);
  const prior = s.pages;
  assert.equal((await s.read()).total, 45);
  assert.equal(s.pages, prior);
  s.targets[9].originIdeaRef = null;
  assert.equal((await inspect()).issues.length, 0);
  assert.equal((await s.read()).total, 44);
  s.targets.splice(10, 1);
  await assert.rejects(s.reader.readIntake({ callerId: "console", deliveryId: "delivery-11" }), { statusCode: 404 });
  assert.equal((await s.read()).total, 43);
});

test("origin scopes both counts and exact searches without changing the workspace total", async t => {
  const s = rehearsal(t);
  const first = await s.read({origin:"proposal"});
  assert.equal(first.handoff_total, 45);
  assert.equal(first.total, 45);
  const other = await s.read({origin:"prototype", q:"Epic #1"});
  assert.equal(other.handoff_total, 45);
  assert.deepEqual(other.counts, {consumed:0, unverified:0});
  assert.equal(other.total, 0);
  await assert.rejects(s.read({origin:"all", cursor:first.next_cursor}), {statusCode:409});
  await assert.rejects(s.read({origin:"invalid"}), {statusCode:400});
});

test("only reciprocal Proposal links can identify a source without a receipt",async t=>{
  const s=rehearsal(t,1);
  const target="openproject://work_packages/1";
  const linked="openproject://work_packages/2";
  s.targets[0].originIdeaRef="idea-2";
  const projection={proposal_id:"idea-2",record_ref:linked,delivery_ref:target,route:null,handoff:{state:"not-requested"}};
  s.deps.proposalWorkflowService.getProjection=async()=>projection;
  const page=await s.read({q:linked});
  assert.deepEqual(page.counts,{consumed:0,unverified:1});
  assert.equal(page.rows[0].linked_proposal_ref,linked);
  assert.equal(page.rows[0].receipt_ref,null);
  const inspect=()=>s.reader.readIntake({callerId:"console",deliveryId:"delivery-1"});
  const exact=await inspect();
  assert.deepEqual(exact.sources,[]);
  assert.equal(exact.issues[0].reason,"link-only");
  assert.equal(exact.issues[0].linked_proposal_ref,linked);
  projection.delivery_ref="openproject://work_packages/3";
  const conflict=await inspect();
  assert.equal(conflict.issues[0].reason,"conflict");
  assert.equal(conflict.issues[0].linked_proposal_ref,undefined);
  assert.equal((await s.read()).rows[0].linked_proposal_ref,undefined);
  projection.delivery_ref=null;
  assert.equal((await inspect()).issues[0].linked_proposal_ref,undefined);
});

test("receipt date comes from the applied event, never the latest Proposal edit",async t=>{
  const s=rehearsal(t,1);
  const owner=s.deps.proposalWorkflowService;
  const projection=await owner.getProjection({proposalId:"idea-1"});
  projection.updated_at="2026-11-23T10:23:00Z";
  const event={occurred_at:"2026-08-16T03:10:00Z",actor:{id:"service"}};
  owner.getIntakeEvidence=async()=>({projection,event});
  const exact=()=>s.reader.readIntake({callerId:"console",deliveryId:"delivery-1"});
  assert.equal((await s.read()).rows[0].recorded_at,undefined);
  const row=(await exact()).sources[0];
  assert.equal(row.recorded_at,event.occurred_at);
  assert.equal(row.actor,"service");
  owner.getIntakeEvidence=async()=>({projection,event:null});
  const missing=(await exact()).sources[0];
  assert.equal(missing.recorded_at,null);
  assert.equal(missing.actor,null);
});

test("Delivery edits reuse only unchanged confirmed Proposal summaries under the same checked scope", async t=>{
  const s=rehearsal(t,104);
  for (const target of s.targets) target.recordVersion=1;
  const batches=[];
  let sourceVersion=1;
  s.deps.intakeOptions.probe=async()=>({
    delivery:{total:s.targets.length,version:s.version},proposals:{total:104,version:sourceVersion}});
  s.deps.proposalWorkflowService.intakePageReader=async ids=>{
    batches.push(ids);
    return async id=>{
      const i=Number(id.slice(5));
      return {record_ref:"openproject://work_packages/"+i, delivery_ref:"openproject://work_packages/"+i,
        handoff:{state:i===104?"pending":"not-requested"},route:null};
    };
  };
  s.restart();
  await s.read();
  assert.deepEqual(batches.splice(0).map(batch=>batch.length),[50,50,4]);
  assert.equal((await s.read({q:"openproject://work_packages/1"})).total,1);
  s.targets[50].title="New title";
  s.targets[50].recordVersion++;
  s.version++;
  s.now+=200_000;
  assert.equal((await s.read({q:"#51"})).rows[0].title,"New title");
  assert.deepEqual(batches.splice(0),[["idea-51"],["idea-104"]]);
  s.targets.shift();
  s.version++;
  assert.equal((await s.read({q:"#1"})).total,0);
  assert.deepEqual(batches.splice(0),[["idea-104"]]);
  s.now+=100_001;
  await s.read();
  assert.equal(batches.splice(0).flat().length,103);
  sourceVersion++;
  await s.read();
  assert.equal(batches.splice(0).flat().length,103);
  await s.read({},"another-operator");
  assert.equal(batches.splice(0).flat().length,103);
});
