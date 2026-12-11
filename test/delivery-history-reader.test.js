import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliveryHistoryReader } from '../src/delivery-history-reader.js';
import { encodePrototypeDeliveryTargetMarker } from '../src/delivery-ingress/prototype-adapter.js';
const ref='openproject://work_packages/42';
const target={recordId:42,recordRef:ref,title:'Synthetic completed product',ownerRepo:'sample-owner',status:'done',recordVersion:8,description:''};
const custody={classification:'existing-repo',owner:'sample-owner',source_ref:'repo://sample-owner',repository_gate_state:'resolved',rationale:'Owner source admission'};

test('archive scopes the exact item without loading a tree or requiring an ingress or authoring handoff',async()=>{
 const d=dependencies();let activityReads=0;
 d.deliveryService.readDeliveryHistoryTarget=async()=>target;
 d.deliveryService.getDeliveryExecutionSummary=async()=>{throw Error('Unnecessary tree scan');};
 d.prototypeDeliveryApplicationService.readTarget=async()=>{throw Error('private old ingress failure');};
 d.refinementService.project=async()=>{throw Error('Authoring eligibility must not gate history');};
 d.refinementService.readHistory=async()=>({source_ref:ref,history:[],records:[]});
 d.deliveryService.getDeliveryActivityPage=async({deliveryId,page,limit})=>{
  activityReads++;assert.equal(deliveryId,'delivery-42');assert.equal(page,1);assert.equal(limit,2);
  return {total:3,offset:page,pageSize:limit,items:[{id:1,createdAt:'2026-10-23T01:00:00Z',version:1,type:'Activity',userName:'Original author',details:['<strong>Item created</strong>'],comment:''},
   {id:2,createdAt:'2026-10-23T02:00:00Z',version:1,type:'Activity::Comment',userName:'Original author',details:[],comment:'OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {"private":"do not expose raw markers"}'}]};
 };
 const p=await createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42',activityLimit:2});
 assert.equal(activityReads,1);assert.equal(p.sections.intake.state,'unavailable');assert.equal(p.sections.work_design.state,'current');assert.equal(p.sections.refinement.state,'current');assert.equal(p.activity.state,'current');assert.equal(p.activity.has_more,true);
 assert.deepEqual(p.activity.items.map(e=>e.title),['Item created','Comment recorded']);assert.equal(p.activity.items[0].event_id,ref+'/activities/1');assert.equal(p.activity.items[0].actor,'Original author');assert.doesNotMatch(JSON.stringify(p),/private old ingress|do not expose raw markers|<strong>/);
});

test('activity paging is bounded before owner reads and a failed activity read does not erase verified receipts',async()=>{
 const d=dependencies();let calls=0;d.deliveryService.getDeliveryExecutionSummary=async()=>{calls++;return {delivery_record_ref:ref};};
 const reader=createDeliveryHistoryReader(d);
 for(const query of [{activityPage:0},{activityPage:1.5},{activityLimit:51}])await assert.rejects(reader.readHistory({deliveryId:'delivery-42',...query}),e=>e.code==='delivery_activity_page_invalid');
 assert.equal(calls,0);d.deliveryService.getDeliveryActivityPage=async()=>{throw Error('private activity read failed');};
 const p=await reader.readHistory({deliveryId:'delivery-42'});assert.equal(p.activity.state,'unavailable');assert.equal(p.history_state,'partial');assert.equal(p.sections.work_design.data.records[0].receipt_ref,'receipt:design-original');assert.doesNotMatch(JSON.stringify(p),/private activity/);
});
function entry(){return {ingress_id:'ingress:original',source:{record_ref:'record://prototypes/sample',record_version:'v1',packet_ref:'packet:original',baseline_ref:'baseline:original',custody},target:{record_ref:ref,owner_repo:'sample-owner'},receipt:{receipt_ref:'receipt:intake-original',content_digest:'sha256:original',recorded_at:'2026-10-24T01:00:00Z',custody:{uri:ref+'/activities/1'}},operator_decision:{operator_id:'operator:sample'}};}
function dependencies(){return {
 deliveryService:{async getDeliveryExecutionSummary(){return {delivery_record_ref:ref};},async getDeliveryActivityPage(){return {items:[],total:0};}},
 prototypeDeliveryApplicationService:{async readTarget(){return {target,source_kind:'prototype',application:entry()};},async listTargets(){return [target];}},
 proposalWorkflowService:{async getProjection(){return {record_ref:'openproject://work_packages/10',record_version:'v3',route:{target:'delivery',source_custody:custody},handoff:{state:'applied',packet_ref:'proposal:packet',target_record_ref:ref,target_receipt_ref:'receipt:proposal'}};}},
 workDesignService:{async project(input){assert.equal(input.packageId,'delivery-package:42');return {source:{ref},state:'applied',history:[{application_id:'design:original',status:'applied',applied_at:'2026-10-24T02:00:00Z',applied_by:'operator:sample',receipt:{ref:'receipt:design-original',digest:'sha256:original'},target:{delivery_ref:ref,created_refs:['openproject://work_packages/43'],updated_refs:[],reused_refs:[]}}]};}},
 refinementService:{async project(){return {packet:{source:{source_ref:ref}},latest_run:{state:'completed'},history:[{run_id:'refinement:original',state:'completed',receipt:{applied_at:'2026-10-24T03:00:00Z',applied_by:'operator:sample',receipt_ref:'receipt:refinement-original',receipt_digest:'sha256:original',source_work_design_receipt_id:'design:original',target:{delivery_ref:ref,created_refs:[],updated_refs:[],reused_refs:[]}}}]};}},
 deliveryCloseoutService:{async getProjection(){return {record_ref:ref,package:{status:'done'},outcome_history:[{delivery_id:'delivery-42',event_id:'closeout:original',status:'applied',occurred_at:'2026-10-24T04:00:00Z',operator_id:'operator:sample',outcome_ref:'outcome:closeout-original',command_digest:'sha256:command',receipt:{ref:'receipt:closeout-original',digest:'sha256:receipt'}}]};}},
 clock:()=>new Date('2026-10-26T00:00:00Z')};}

test('native history preserves original successful evidence and reads inactive records without any apply capability',async()=>{
 const d=dependencies(), prior=structuredClone(entry());const reader=createDeliveryHistoryReader(d);const p=await reader.readHistory({deliveryId:'delivery-42',callerId:'reader'});
 assert.equal(p.history_state,'current');assert.equal(p.mutation_authority,'none');assert.equal(p.sections.work_design.data.state,'applied');assert.equal(p.sections.refinement.data.state,'completed');assert.equal(p.sections.closeout.data.state,'done');assert.deepEqual(p.events.map(e=>e.receipt_ref),['receipt:closeout-original','receipt:refinement-original','receipt:design-original','receipt:intake-original']);assert.deepEqual(p.sections.intake.data.custody,prior.source.custody);assert.equal(p.sections.work_design.data.records[0].evidence_refs[1],'openproject://work_packages/43');assert.equal(p.events.at(-1).occurred_at,prior.receipt.recorded_at);assert.equal(p.sections.closeout.data.records[0].receipt_ref,'receipt:closeout-original');assert.equal(p.sections.closeout.data.records[0].digest,'sha256:receipt');assert.ok(p.sections.closeout.data.records[0].evidence_refs.includes('outcome:closeout-original'));
});
test('a failed or foreign owner section is unavailable rather than empty or successful',async()=>{
 const d=dependencies();d.workDesignService.project=async()=>{throw new Error('private unavailable owner details');};d.refinementService.project=async()=>({packet:{source:{source_ref:'openproject://work_packages/999'}},history:[]});const p=await createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42'});assert.equal(p.history_state,'partial');assert.equal(p.sections.work_design.state,'unavailable');assert.equal(p.sections.work_design.data,null);assert.equal(p.sections.refinement.state,'unavailable');assert.equal(p.sections.closeout.state,'current');assert.doesNotMatch(JSON.stringify(p),/private unavailable/);
});
test('absent application evidence never creates a consumed record or historical event',async()=>{
 const d=dependencies();d.prototypeDeliveryApplicationService.readTarget=async()=>({target,source_kind:'prototype',application:null});const p=await createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42'});assert.equal(p.sections.intake.state,'unavailable');assert.equal(p.history_state,'partial');assert.equal(p.events.some(x=>x.title==='Intake consumed'),false);
});
test('scope validation rejects non-Delivery targets before original evidence can be exposed',async()=>{
 const d=dependencies();d.deliveryService.getDeliveryExecutionSummary=async()=>null;let reads=0;d.prototypeDeliveryApplicationService.readTarget=async()=>{reads++;throw Error('should not read');};await assert.rejects(createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42'}),e=>e.code==='delivery_not_found');assert.equal(reads,0);await assert.rejects(createDeliveryHistoryReader(d).readHistory({deliveryId:'42'}),e=>e.code==='delivery_history_id_invalid');
});
test('Proposal ingress requires exact applied reciprocal target and custody rather than a source name',async()=>{
 const d=dependencies();d.prototypeDeliveryApplicationService.readTarget=async()=>({target:{...target,originIdeaRef:'idea-10'},source_kind:'proposal',application:null});let p=await createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42'});assert.equal(p.sections.intake.data.state,'consumed');assert.equal(p.sections.intake.data.recorded_at,null);assert.equal(p.sections.intake.data.source_version,'not-projected');assert.equal(p.events.some(e=>e.title==='Intake consumed'),false);d.proposalWorkflowService.getProjection=async()=>({route:{target:'delivery'},handoff:{state:'applied',target_record_ref:'openproject://work_packages/99'}});p=await createDeliveryHistoryReader(d).readHistory({deliveryId:'delivery-42'});assert.equal(p.sections.intake.state,'unavailable');
});
test('native target pages inspect only one bounded page, preserve original proof, and identify targets without ingress',async()=>{
 const d=dependencies();let reads=0;
 d.prototypeDeliveryApplicationService.listTargets=async()=>{throw Error('Global target scan must not run in page mode');};
 d.prototypeDeliveryApplicationService.listTargetPage=async({page,limit,recordId})=>{
  reads++;assert.equal(limit,recordId?1:20);
  return {targets:recordId?[{...target,originIdeaRef:'idea-10'}]:page===1?[{...target,originIdeaRef:'idea-10'},{...target,recordId:43,recordRef:'openproject://work_packages/43',originIdeaRef:null}]:[],page:{number:page,has_more:!recordId&&page===1}};
 };
 d.proposalWorkflowService.getProjection=async()=>({record_ref:'openproject://work_packages/10',route:{target:'delivery',source_custody:custody},handoff:{state:'applied',packet_ref:'packet:original',target_record_ref:ref,target_receipt_ref:'receipt:original'}});
 const reader=createDeliveryHistoryReader(d),first=await reader.readIntake({page:1});
 assert.equal(reads,1);assert.equal(first.sources[0].receipt_ref,'receipt:original');assert.deepEqual(first.inspected_target_refs,[ref,'openproject://work_packages/43']);assert.equal(first.page.has_more,true);
 const exact=await reader.readIntake({deliveryId:'delivery-42'});assert.equal(reads,2);assert.equal(exact.sources[0].receipt_ref,'receipt:original');assert.equal(exact.page.has_more,false);
 for(const query of [{cursor:'after:42',page:1},{deliveryId:'delivery-42',page:1},{deliveryId:'delivery-42',search:'x'},{search:'x'}])await assert.rejects(reader.readIntake(query),e=>e.statusCode===400);
});

test("operating Intake reads one scoped native page and rejects terminal targets", async () => {
  const owners = dependencies();
  const requested = [];
  let status = "parked";
  owners.prototypeDeliveryApplicationService.listTargetPage = async query => {
    requested.push(query);
    return { targets: [{ ...target, status }], page: { number: query.page, has_more: false } };
  };
  const reader = createDeliveryHistoryReader(owners);
  await assert.rejects(reader.readIntake({ scope: "operating" }), { code: "delivery_intake_page_invalid" });
  const activity = await reader.readIntake({ scope: "operating", page: 1 });
  assert.deepEqual(activity.inspected_target_refs, [ref]);
  assert.deepEqual(requested, [{ limit: 20, page: 1, scope: "operating", search: "", recordId: null }]);
  status = "done";
  await assert.rejects(reader.readIntake({ scope: "operating", page: 1 }), { code: "delivery_intake_scope_invalid" });
});

test('native intake is paginated, bounded, independently fails closed and does not scan unrelated targets',async()=>{
 const d=dependencies();const marker=encodePrototypeDeliveryTargetMarker({schema_version:1,application_id:'application:test',ingress_id:'ingress:test',source_record_ref:'record:test',source_record_version:'v1',packet_ref:'packet:test',packet_digest:'sha256:test',baseline_ref:'baseline:test',operator_decision:{decision:'apply',operator_id:'reader',decision_ref:'decision:test'},readiness_receipt_ref:{uri:'receipt:test',digest:'sha256:test'}});
 d.prototypeDeliveryApplicationService.listTargets=async()=>[{...target,description:marker},{...target,recordId:44,recordRef:'openproject://work_packages/44',description:marker},{...target,recordId:45,recordRef:'openproject://work_packages/45',description:''}];let reads=0;d.prototypeDeliveryApplicationService.readTarget=async({recordId})=>{reads++;if(recordId===44)throw Error('owner unavailable');return {target,source_kind:'prototype',application:entry()};};const reader=createDeliveryHistoryReader(d);const first=await reader.readIntake({limit:1});assert.equal(first.sources.length,1);assert.equal(first.next_cursor,'after:42');const second=await reader.readIntake({limit:1,cursor:first.next_cursor});assert.equal(second.sources.length,0);assert.equal(second.issues[0].target_ref,'openproject://work_packages/44');assert.equal(second.coverage.state,'partial');assert.equal(second.next_cursor,null);assert.equal(reads,2);await assert.rejects(reader.readIntake({limit:21}),e=>e.code==='delivery_intake_page_invalid');await assert.rejects(reader.readIntake({cursor:'after:not-id'}),e=>e.code==='delivery_intake_page_invalid');
});


test('Proposal Intake reuses the fresh scoped collection target while rereading original source proof on every request', async () => {
 const d=dependencies();let sourceReads=0;let receipt='receipt:proposal-original';
 d.prototypeDeliveryApplicationService.listTargets=async()=>[{...target,originIdeaRef:'idea-10'}];
 d.prototypeDeliveryApplicationService.readTarget=async()=>{throw Error('Unnecessary target/schema roundtrip');};
 d.proposalWorkflowService.getProjection=async()=>{sourceReads++;return {record_ref:'openproject://work_packages/10',record_version:'current-version-99',route:{target:'delivery',source_custody:custody},handoff:{state:'applied',packet_ref:'packet:original',target_record_ref:ref,target_receipt_ref:receipt}};};
 const reader=createDeliveryHistoryReader(d);const first=await reader.readIntake({});
 assert.equal(first.sources.length,1);assert.equal(first.sources[0].receipt_ref,receipt);assert.equal(first.sources[0].source_version,'not-projected');
 receipt='receipt:proposal-current';const second=await reader.readIntake({});
 assert.equal(second.sources[0].receipt_ref,receipt);assert.equal(sourceReads,2);assert.equal(second.coverage.state,'current');
 d.prototypeDeliveryApplicationService.listTargets=async()=>[{...target,recordRef:'openproject://work_packages/999',originIdeaRef:'idea-10'}];
 const foreign=await reader.readIntake({});assert.equal(foreign.sources.length,0);assert.equal(foreign.coverage.state,'partial');assert.equal(sourceReads,2);
});
