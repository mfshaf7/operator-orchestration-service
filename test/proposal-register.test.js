import test from "node:test";
import assert from "node:assert/strict";
import {createProposalRegisterReader} from "../src/proposal-workflow/register.js";
import {createProposalWorkflowService} from "../src/proposal-workflow/service.js";

function fixture(count=61, changes={}) {
  const calls=[], rows=Array.from({length:count},(_,index)=>({ideaId:`idea-${count-index}`,recordRef:`openproject://work_packages/${count-index}`,createdAt:"2026-11-05T00:00:00Z",title:`Idea ${count-index}`,body:"Useful source",status:"captured",deliveryRef:null,...changes}));
  const client={async listIdeas({limit,offset}){calls.push(["list",offset]);return {items:rows.slice((offset-1)*limit,offset*limit),total:rows.length,limit,offset};},
    async listProposalActivities(){throw new Error("Register opened history");},async getIdea(){throw new Error("Register fetched individual record");},
    async listPrototypeDeliveryApplicationTargets({recordIds,statusOnly}){calls.push(["linked",recordIds,statusOnly]);return recordIds.map(id=>({recordId:id,recordRef:`openproject://work_packages/${id}`,status:"retired"}));}};
  const read=createProposalRegisterReader({openProjectClient:client,projectRecord:row=>({schema_version:1,proposal_id:row.ideaId,record_ref:row.recordRef,title:row.title,body:row.body,updated_at:row.createdAt,record_version:"version-1",projection_state:"current",status:row.status,
    delivery_ref:row.deliveryRef,source:{ingress:row.ingress??"console"},route:row.route??null,handoff:{state:"not-requested"}})});
  return {read,rows,calls,client};
}
test("register reads one collection page, no record history, then continues without an inventory ceiling",async()=>{
 const h=fixture(301);let cursor=null,seen=[];
 do{const page=await h.read({cursor});assert.ok(page.records.length<=25);assert.equal(page.source_total,301);assert.ok(page.records.every(row=>row.summaryOnly && !row.history.events.length));seen.push(...page.records.map(row=>row.projection.proposal_id));cursor=page.next_cursor;}while(cursor);
 assert.equal(seen.length,301);assert.equal(new Set(seen).size,301);assert.equal(h.calls.length,13);
});
test("sparse global search remains bounded and gives explicit continuation to matches beyond the first scan",async()=>{
 const h=fixture(151);const page=await h.read({query:"Idea 1"});assert.equal(h.calls.length,1); // IDs151..127 match25 immediately.
 assert.equal(page.records.length,25);
 const sparse=await h.read({query:"Idea 2"});assert.equal(sparse.records.length,0);assert.ok(sparse.next_cursor);
 const rest=await h.read({query:"Idea 2",cursor:sparse.next_cursor});assert.ok(rest.records.some(row=>row.projection.proposal_id==="idea-2"));
});
test("cursor rejects another search/filter and detects an inventory shift instead of dropping or duplicating records",async()=>{
 const h=fixture();const first=await h.read();await assert.rejects(h.read({query:"other",cursor:first.next_cursor}),error=>error.code==="proposal_register_query_invalid");
 h.rows.pop();await assert.rejects(h.read({cursor:first.next_cursor}),error=>error.code==="proposal_register_changed");
});
test("page filters retain downstream retired truth using an exact scoped metadata read",async()=>{
 const h=fixture(2,{status:"accepted",deliveryRef:"openproject://work_packages/901"});const page=await h.read({status:"retired"});assert.equal(page.records.length,2);assert.deepEqual(h.calls,[["list",1],["linked",[901],true]]);
 assert.ok(page.records.every(row=>row.deliveryLink.status==="retired" && row.deliveryLink.sourceState==="current"));
});
test("overview retains the handoff source reference without loading Delivery or detailed text",async()=>{
 const h=fixture(26,{status:"accepted",deliveryRef:"openproject://work_packages/901"});
 const first=await h.read({view:"overview"});
 assert.deepEqual(h.calls,[["list",1]]);
 assert.ok(first.records.every(row=>row.projection.body===null && row.projection.delivery_ref==="openproject://work_packages/901" && !row.deliveryLink));
 await assert.rejects(h.read({cursor:first.next_cursor}),{code:"proposal_register_query_invalid"});
 const next=await h.read({view:"overview",cursor:first.next_cursor});
 assert.equal(next.records.length,1);
 assert.equal(next.next_cursor,null);
});
test("summary continues across the backlog and counts the same grouped states as the register", async () => {
  const h = fixture(126);
  h.rows[1].status = "triaged";
  h.rows[2].status = "parked";
  h.rows[100].status = "accepted";
  h.rows[101].status = "accepted";
  h.rows[101].route = { source_custody: { repository_gate_state: "pending" } };
  h.rows[122].status = "accepted";
  h.rows[122].deliveryRef = "openproject://work_packages/901";
  const first = await h.read({ view: "summary", query: "useful" });
  assert.equal(first.records.length, 0);
  assert.equal(first.counts["waiting-on-repository"], 0);
  assert.deepEqual(h.calls, [["list", 1]]);
  await assert.rejects(h.read({ query: "useful", cursor: first.next_cursor }), { code: "proposal_register_query_invalid" });
  const last = await h.read({ view: "summary", query: "useful", cursor: first.next_cursor });
  assert.equal(last.next_cursor, null);
  assert.equal(last.counts["waiting-on-repository"], 1);
  assert.equal(last.counts.retired, 1);
  const counts = Object.fromEntries(Object.keys(first.counts).map(status => [status, first.counts[status] + last.counts[status]]));
  for (const [status, expected] of [
    ["review", counts.captured + counts.triaged + counts["ready-to-route"]],
    ["waiting", counts["waiting-on-repository"] + counts["waiting-on-source"]],
    ["non-retired", 126 - counts.retired],
  ]) {
    let cursor = null, found = 0;
    do {
      const page = await h.read({ query: "useful", status, cursor });
      found += page.records.length;
      cursor = page.next_cursor;
    } while (cursor);
    assert.equal(found, expected);
  }
});
test("summary cannot count linked Proposal retirement when the Delivery read fails", async () => {
  const h = fixture(1, { status: "accepted", deliveryRef: "openproject://work_packages/901" });
  h.client.listPrototypeDeliveryApplicationTargets = async () => { throw new Error("Offline"); };
  await assert.rejects(h.read({ view: "summary" }), { code: "proposal_summary_source_unavailable" });
});
test("unverified linked status cannot manufacture Done rows or an empty Retired selection", async () => {
  const h = fixture(2, { status: "accepted", deliveryRef: "openproject://work_packages/901" });
  h.rows[1].status = "implemented";
  h.client.listPrototypeDeliveryApplicationTargets = async () => { throw new Error("Offline"); };
  const page = await h.read();
  assert.equal(page.records.length, 2);
  assert.equal(page.records[0].deliveryLink.sourceState, "unavailable");
  for (const selection of [{status:"done"}, {status:"retired"}, {status:"non-retired"}, {query:"retired"}]) {
    await assert.rejects(h.read(selection), {code:"proposal_register_status_unavailable"});
  }
  const waiting = await h.read({status:"waiting-on-source"});
  assert.deepEqual(waiting.records.map(row => row.projection.proposal_id), ["idea-2"]);
  const independent = await h.read({view:"summary",query:"idea-1"});
  assert.equal(independent.counts.done, 1);
  const empty = await h.read({view:"summary",query:"outside this scope"});
  assert.ok(Object.values(empty.counts).every(value => value === 0));
});
test("native malformed page metadata fails closed",async()=>{
 const h=fixture();h.client.listIdeas=async()=>({items:[],total:61,limit:25,offset:1});await assert.rejects(h.read(),error=>error.code==="proposal_register_source_invalid");
});
test("production register projector uses canonical summary state without activity scans or invented event receipts",async()=>{
 const h=fixture(1);h.rows[0]={...h.rows[0],lockVersion:1,updatedAt:"2026-11-05T00:00:00Z",source:{surface:"governance-operations-console"},workflowState:null,triageSummary:null,operatorDecisionNotes:null};
 const reader=createProposalWorkflowService({openProjectClient:h.client});const page=await reader.getRegister();assert.equal(page.records[0].projection.status,"captured");assert.equal(page.records[0].projection.last_event_ref,null);assert.equal(page.records[0].summaryOnly,true);assert.deepEqual(h.calls,[["list",1]]);
});

test("counts read 100 ideas once, query only relevant Delivery links and preserve 25-row cursor units", async () => {
  const h = fixture(201, {status: "implemented", deliveryRef: "openproject://work_packages/888"});
  h.rows[3].status = h.rows[88].status = h.rows[199].status = "accepted";
  h.rows[3].deliveryRef = h.rows[88].deliveryRef = "openproject://work_packages/500";
  const first = await h.read({view:"summary"});
  assert.equal(first.counts.retired, 2);
  assert.equal(first.counts.done, 98);
  assert.deepEqual(h.calls, [["list", 1], ["linked", [500], true]]);
  const position = JSON.parse(Buffer.from(first.next_cursor, "base64url"));
  assert.equal(position.page, 5);
  const next = await h.read({view:"summary", cursor:first.next_cursor});
  const last = await h.read({view:"summary", cursor:next.next_cursor});
  assert.equal(next.counts.retired, 1);
  assert.equal(next.counts.done, 99);
  assert.equal(last.counts.done, 1);
  assert.equal(last.next_cursor, null);
  assert.deepEqual(h.calls.slice(2), [["list", 2], ["linked", [888], true], ["list", 3]]);
  for (const page of [2, 4, 6]) {
    const cursor = Buffer.from(JSON.stringify({...position,page})).toString("base64url");
    await assert.rejects(h.read({view:"summary",cursor}), {code:"proposal_register_query_invalid"});
  }
  h.rows.pop();
  await assert.rejects(h.read({view:"summary",cursor:first.next_cursor}), {code:"proposal_register_changed"});
});

test("search covers the full source but the register only carries short excerpts", async () => {
  const h = fixture(1);
  const text = "a".repeat(240) + "🌿" + " long context beyond the first screen";
  h.rows[0].body = text;
  const page = await h.read({query:"long context beyond"});
  assert.equal(page.records[0].projection.body, "a".repeat(240) + "🌿");
  assert.equal(h.rows[0].body, text);
  assert.equal((await h.read({view:"summary",query:"long context beyond"})).counts.captured,1);
  h.rows[0].body = "a".repeat(240) + "   🌿 more";
  assert.equal((await h.read()).records[0].projection.body, "a".repeat(240) + " 🌿");
});

test("missing or contradictory statuses remain unknown and denial propagates", async () => {
  const h = fixture(1,{status:"accepted",deliveryRef:"openproject://work_packages/999"});
  const target = status => ({recordRef:h.rows[0].deliveryRef,status});
  for (const targets of [[], [target("unsupported")], [target("done"), target("retired")]]) {
    h.client.listPrototypeDeliveryApplicationTargets = async () => targets;
    assert.equal((await h.read()).records[0].deliveryLink.sourceState,"unavailable");
    await assert.rejects(h.read({view:"summary"}), {code:"proposal_summary_source_unavailable"});
  }
  for (const statusCode of [401,403]) {
    h.client.listPrototypeDeliveryApplicationTargets = async () => {throw Object.assign(new Error("Denied"),{statusCode});};
    for (const view of [null,"summary"]) await assert.rejects(h.read({view}), {statusCode});
  }
});

test("source-filtered Proposal search verifies only relevant links without losing positions", async()=>{
  const h=fixture(251,{status:"accepted",deliveryRef:"openproject://work_packages/901",
    lockVersion:1,updatedAt:"2026-11-05T00:00:00Z",workflowState:null,triageSummary:null,operatorDecisionNotes:null});
  h.rows.forEach((row,i)=>{
    row.source={surface:i<200?"telegram":"github-webhook"};
    if(i>=200)row.deliveryRef="openproject://work_packages/902";
  });
  const service=createProposalWorkflowService({openProjectClient:h.client});
  for(const view of [null,"summary"]){
    h.calls.length=0;
    let cursor=null,total=0;
    const ids=[];
    do{
      const page=await service.getRegister({ingress:"api",query:"useful",view,cursor});
      if(!cursor) {
        assert.equal(h.calls.filter(c=>c[0]==="list").length,view?1:4);
        assert.equal(h.calls.filter(c=>c[0]==="linked").length,0);
        assert.ok(page.next_cursor);
      }
      total+=view?page.counts.retired:page.records.length;
      ids.push(...page.records.map(row=>row.projection.proposal_id));
      cursor=page.next_cursor;
    }while(cursor);
    assert.equal(total,51);
    if(!view)assert.equal(new Set(ids).size,51);
    assert.ok(h.calls.some(c=>c[0]==="linked"));
    for(const c of h.calls.filter(c=>c[0]==="linked"))assert.deepEqual(c[1],[902]);
  }
});
