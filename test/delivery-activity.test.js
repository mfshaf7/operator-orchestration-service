import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createApp } from "../src/app.js";
import { createDeliveryHistoryReader } from "../src/delivery-history-reader.js";
import { canonicalDigest } from "../src/delivery-art/canonical-json.js";
import { encodeRefinementReceiptEvent } from "../src/refinement/receipt-event.js";

const callerId = "governance-operations-console";
const recent = "view=recent&limit=8";
const history = "view=history&limit=20&page=0&area=all&person=all&q=";
const ref = "openproject://work_packages/42";
const automation = "/api/v3/users/17";
const stamp = new Date().toISOString();
function data(){
  const state = { reads:0, version:1, probes:0, current:Date.now(), denied:false };
  const root = {title:"Example",recordRef:ref,recordId:42,recordVersion:1,description:"",originIdeaRef:"idea-14"};
  const receipt = {schema_version:1,event_type:"apply-receipt",run_id:"refinement-1",request_digest:"sample",
    applied_by:"operator",applied_at:stamp,target:{delivery_ref:ref,readback_complete:true}};
  const comment = encodeRefinementReceiptEvent({...receipt,content_digest:canonicalDigest(receipt)});
  const items = Array.from({length:38},(_,i)=>({userName:"operator",userRef:"/api/v3/users/1",createdAt:stamp,
    comment:i===0 ? comment : "private detail",id:i+1,type:"Activity::Comment"}));
  items.push({userRef:automation,id:39,comment});
  const client = {
    async probeIntakeSources(){
      state.probes++;
      if (state.denied) throw Object.assign(new Error(),{statusCode:403});
      return {delivery:{total:1,latest:[42,state.version,stamp]},proposals:{total:1}};
    },
    async getWorkDesignAutomationUserRef(){return automation;},
    async listDeliveryRegisterPage(){return {targets:[root],page:{number:1,total:1,has_more:false}};},
    async listWorkDesignApplicationActivities(){
      state.reads++;
      if (state.race) state.version++;
      if (state.fail) throw Object.assign(new Error(),{statusCode:state.fail});
      return {items,offset:1,total:items.length,count:items.length,collectionMode:"unpaged"};
    }
  };
  const proposals = {
    async intakePageReader(){return async()=>({record_ref:"openproject://work_packages/14",
      route:{target:"delivery",source_custody:{repository_gate_state:"not-required"}},
      handoff:{target_record_ref:ref,state:"applied",packet_ref:"packet:14",target_receipt_ref:"receipt:14"}});},
    async handoffEvent(id,receipt){
      assert.equal(id,"idea-14");assert.equal(receipt,"receipt:14");
      return {actor:{kind:"operator",id:"operator"},occurred_at:stamp};
    }
  };
  const reader = createDeliveryHistoryReader({openProjectClient:client,proposalWorkflowService:proposals,clock:()=>new Date(state.current)});
  function read(query=recent,operatorId="operator") {
    return reader.readActivity({callerId,operatorId,query:new URLSearchParams(query)});
  }
  return {state,read,client,proposals,items,root,reader};
}

test("one activity revision supplies both views and authenticates operator actions",async()=>{
  const {state,read}=data();
  const [first,full]=await Promise.all([read(),read(history)]);
  assert.equal(first.partial,false);
  assert.equal(first.events.length,8);
  assert.equal(first.handoff_total,1);
  assert.equal(full.more,true);
  const last = await read(history.replace("page=0","page=1")+"&revision="+full.revision);
  assert.equal(last.more,false);
  assert.equal(new Set([...full.events,...last.events].map(e=>e.id)).size,40);
  const mine = await read(history.replace("person=all","person=mine"));
  assert.deepEqual(mine.events.map(e=>e.area).sort(),["Intake","Refinement"]);
  assert.equal((await read(history.replace("area=all","area=Work+items")+"Example")).events.length,20);
  assert.doesNotMatch(JSON.stringify([full,last]),/private detail|OOS_|request_digest/);
  assert.equal(state.reads,1);
  assert.equal((await read(history.replace("person=all","person=mine"),"other")).events.length,0);
  assert.equal(state.reads,2);
  state.version++;
  await assert.rejects(read(history.replace("page=0","page=1")+"&revision="+full.revision),{statusCode:409});
});
test("denial, invalid data and concurrent changes never become verified empty results",async()=>{
  const {state,read,items}=data();
  await assert.rejects(read(recent+"&limit=8"),{statusCode:400});
  await assert.rejects(read(history.replace("page=0","page=1")),{statusCode:400});
  assert.equal(state.probes,0);
  await read();
  state.denied=true;
  await assert.rejects(read(),{statusCode:403});
  state.denied=false;
  state.fail=403;
  await assert.rejects(read(),{statusCode:403});
  state.fail=503;
  await assert.rejects(read(),{statusCode:503});
  state.fail=false;
  state.race=true;
  await assert.rejects(read(),{statusCode:409});
  state.race=false;
  items.at(-1).comment += "invalid";
  const page = await read(history.replace("area=all","area=Refinement"));
  assert.equal(page.events.length,0);
  assert.equal(page.partial,true);
  assert.equal(page.handoff_total,null);
  items[1].id=items[0].id;
  await assert.rejects(read(),{statusCode:503});
});
test("Delivery activity authenticates before reads and uses the original authority envelope",async()=>{
  const {state,client,proposals}=data();
  const config={callerAuth:{callerSecrets:{[callerId]:"sample"},allowedIds:[callerId]},
    deliveryArt:{workSession:{callerOperatorBindings:{[callerId]:"operator"}}}};
  const app=createApp({config,openProjectClient:client,proposalWorkflowService:proposals});
  async function call(operator){
    const req=Readable.from([]);
    Object.assign(req,{method:"GET",url:"/v1/delivery-activity?"+recent,headers:{
      accept:"application/vnd.mfshaf7.console-source-projection+json; version=1",
      "x-oos-caller-id":callerId,"x-oos-caller-secret":"sample","x-oos-operator-id":operator}});
    let status,body;
    await app(req,{writeHead(code){status=code;},end(data){body=JSON.parse(data);}});
    return {status,body};
  }
  assert.equal((await call("wrong")).status,403);
  assert.equal(state.probes,0);
  const result=await call("operator");
  assert.equal(result.status,200);
  assert.equal(result.body.binding.record_ref,"openproject://projects/workspace-delivery-art/activity");
  assert.equal(result.body.projection.events.length,8);
});

test("a warm refresh checks membership, then reads only changed journals",async()=>{
  const {state,read,root}=data();
  root.updatedAt = stamp;
  await read();
  state.current+=61_000;
  await read();
  assert.equal(state.reads,1);
  root.recordVersion++;
  state.version++;
  await read();
  assert.equal(state.reads,2);
  state.current+=301_000;
  await read();
  assert.equal(state.reads,3);
});

test("a reciprocal link reuses a complete read without becoming an Intake event or a verified total", async () => {
  const {read, state, root, proposals, client} = data();
  root.updatedAt = stamp;
  const applied = proposals.intakePageReader;
  let pages = 0;
  const list = client.listDeliveryRegisterPage;
  client.listDeliveryRegisterPage = () => { pages++; return list(); };
  proposals.intakePageReader = async () => async () => ({
    proposal_id: "idea-14", record_ref: "openproject://work_packages/14",
    delivery_ref: ref, route: null, handoff: {state:"not-requested"},
  });
  const first = await read();
  assert.equal(first.partial,true);
  assert.equal(first.handoff_total,null);
  const again = await read(history.replace("area=all","area=Intake"));
  assert.deepEqual(again.events,[]);
  assert.equal(again.partial,true);
  assert.equal(state.reads,1);
  assert.equal(pages,1);
  assert.equal(state.probes,3);
  state.current += 61_000;
  await read();
  assert.equal(pages,2);
  assert.equal(state.reads,1);
  state.denied = true;
  await assert.rejects(read(), {statusCode:403});
  state.denied = false;
  proposals.intakePageReader=applied;
  const recovered = await read(history.replace("area=all","area=Intake"));
  assert.equal(recovered.events[0].evidence,"receipt:14");
  assert.equal(recovered.handoff_total,1);
  assert.equal(state.reads,2);
});

test("a missing source or failed verification is retried on the next activity read",async()=>{
  const {read,state,proposals,root}=data();
  root.updatedAt=stamp;
  const applied=proposals.intakePageReader;
  proposals.intakePageReader=async()=>async()=>null;
  assert.equal((await read()).partial,true);
  proposals.intakePageReader=async()=>{throw Object.assign(Error(),{statusCode:503});};
  assert.equal((await read()).partial,true);
  proposals.intakePageReader=applied;
  assert.equal((await read()).partial,false);
  assert.equal(state.reads,3);
});

test("a transfer invalidates Home, including an older read still in flight under the same source hints",async()=>{
  const {reader,read,client,state,root}=data();
  root.updatedAt=stamp;
  const list=client.listWorkDesignApplicationActivities;
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  client.listWorkDesignApplicationActivities=async()=>{
    started.resolve();
    await release.promise;
    return list();
  };
  const earlier=read();
  await started.promise;
  reader.invalidateIntake();
  client.listWorkDesignApplicationActivities=list;
  assert.equal((await read()).handoff_total,1);
  release.resolve();
  await assert.rejects(earlier,{statusCode:409});
  await read();
  assert.equal(state.reads,2);
  reader.invalidateIntake();
  await read();
  assert.equal(state.reads,3);
});
