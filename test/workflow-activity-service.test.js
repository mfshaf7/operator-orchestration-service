import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  WorkflowActivityError,
  createWorkflowActivityService,
} from "../src/workflow-activity/service.js";
import {
  createLifecycleTransitionActivitySource,
  createOrchestrationActivitySource,
} from "../src/workflow-activity/sources.js";

const NOW = "2026-09-28T01:00:00.000Z";
const schema = JSON.parse(readFileSync(
  new URL("../contracts/workflow-activity/workflow-activity-page.schema.json", import.meta.url),
  "utf8",
));
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validatePage = ajv.compile(schema);

function event(id, occurredAt, overrides = {}) {
  return {
    event_id: id,
    action: { id: "state-changed", label: "State changed" },
    actor: { kind: "system", ref: "owner:test" },
    category: "state-change",
    outcome: "succeeded",
    occurred_at: occurredAt,
    correlation_id: "correlation:test",
    causation_id: null,
    evidence_refs: [],
    receipt_ref: null,
    next_actions: [],
    source_ref: "alpha:oos://alpha/1",
    source_revision: "revision:1",
    subject: { kind: "test", label: "Test subject", ref: "subject:1" },
    summary: "State changed.",
    ...overrides,
  };
}

function source(id, events, overrides = {}) {
  return {
    id,
    label: `${id} label`,
    authority: "operator-orchestration-service",
    owner: "operator-orchestration-service",
    async read() {
      return {
        state: "current",
        observed_at: NOW,
        source_revision: `${id}:revision:1`,
        truncated: false,
        events,
      };
    },
    ...overrides,
  };
}

test("workflow activity composes owner events with stable keyset pagination", async () => {
  const alphaEvents = [
    event("alpha:3", "2026-09-28T00:03:00.000Z"),
    event("alpha:1", "2026-09-28T00:01:00.000Z"),
  ];
  const service = createWorkflowActivityService({
    clock: () => new Date(NOW),
    sources: [
      source("alpha", alphaEvents),
      source("beta", [event("beta:2", "2026-09-28T00:02:00.000Z", {
        source_ref: "beta:oos://beta/2",
      })]),
    ],
  });

  const first = await service.list({ callerId: "console", limit: 2 });
  assert.equal(first.projection_status, "current");
  assert.deepEqual(first.events.map((entry) => entry.event_id), ["alpha:3", "beta:2"]);
  assert.ok(first.next_cursor);
  assert.equal(validatePage(first), true, JSON.stringify(validatePage.errors));

  alphaEvents.unshift(event("alpha:4", "2026-09-28T00:04:00.000Z"));
  const second = await service.list({
    callerId: "console",
    cursor: first.next_cursor,
    limit: 2,
  });
  assert.deepEqual(second.events.map((entry) => entry.event_id), ["alpha:1"]);
  assert.equal(second.next_cursor, null);
});

test("workflow activity remains explicitly partial without synthetic events", async () => {
  const unavailable = source("broken", [], {
    async read() {
      const error = new Error("private upstream detail");
      error.code = "owner_unavailable";
      throw error;
    },
  });
  const service = createWorkflowActivityService({
    clock: () => new Date(NOW),
    sources: [source("alpha", [event("alpha:1", NOW)]), unavailable],
  });
  const result = await service.list({ callerId: "console" });
  assert.equal(result.projection_status, "partial");
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.sources.find((entry) => entry.source_id === "broken"), {
    source_id: "broken",
    authority: "operator-orchestration-service",
    owner: "operator-orchestration-service",
    state: "unavailable",
    observed_at: NOW,
    source_revision: "unavailable",
    event_count: 0,
    truncated: false,
    error_code: "owner_unavailable",
  });
});

test("workflow activity fails closed on authorization and conflicting identities", async () => {
  const forbidden = source("forbidden", [], {
    async read() {
      throw new WorkflowActivityError("caller_forbidden", "Forbidden.", 403);
    },
  });
  await assert.rejects(
    createWorkflowActivityService({ sources: [forbidden] }).list({ callerId: "bad" }),
    { code: "caller_forbidden" },
  );

  const conflicting = createWorkflowActivityService({
    sources: [
      source("alpha", [event("shared", NOW)]),
      source("beta", [event("shared", NOW, { summary: "Different." })]),
    ],
  });
  await assert.rejects(
    conflicting.list({ callerId: "console" }),
    { code: "workflow_activity_event_conflict" },
  );
});

test("workflow activity binds cursors to filters and rejects unsupported filters", async () => {
  const service = createWorkflowActivityService({
    sources: [source("alpha", [
      event("alpha:2", "2026-09-28T00:02:00.000Z"),
      event("alpha:1", "2026-09-28T00:01:00.000Z"),
    ])],
  });
  const first = await service.list({ callerId: "console", limit: 1 });
  await assert.rejects(
    service.list({
      callerId: "console",
      cursor: first.next_cursor,
      filters: { outcome: "blocked" },
      limit: 1,
    }),
    { code: "workflow_activity_cursor_invalid" },
  );
  await assert.rejects(
    service.list({ callerId: "console", filters: { sourceId: "unknown" } }),
    { code: "workflow_activity_filter_invalid" },
  );
});

test("canonical sources map lifecycle and orchestration chronology without raw payloads", async () => {
  const lifecycle = createLifecycleTransitionActivitySource({
    async list() {
      return {
        next_cursor: null,
        transitions: [{
          binding: { authority: "operator-orchestration-service" },
          freshness: { observed_at: NOW },
          revision: { event_sequence: 1, source_revision: "transition:2" },
          projection: {
            transition_id: "transition:1",
            route_id: "prototype-to-delivery",
            correlation_id: "correlation:1",
            validation: { receipt_ref: "receipt:validation" },
            admission: { receipt_ref: null },
            application: { receipt_ref: null },
            authority_decisions: [],
            next_action: { action: "record-authority-decision", owner_ref: "security", review_at: null },
            history: {
              truncated: false,
              entries: [{
                artifact_id: "validation:1",
                artifact_kind: "validation-completed",
                authority: { owner_ref: "wgcf", role: "validation-authority" },
                evidence_refs: ["evidence:1"],
                recorded_at: NOW,
                sequence: 1,
              }],
            },
          },
        }],
      };
    },
  }, { clock: () => new Date(NOW) });
  const lifecycleResult = await lifecycle.read({ callerId: "console", limit: 50 });
  assert.equal(lifecycleResult.events[0].receipt_ref, "receipt:validation");
  assert.equal(lifecycleResult.events[0].next_actions[0].owner_ref, "security");

  const orchestration = createOrchestrationActivitySource({
    async listRuns() {
      return [{
        run_id: "run:1",
        definition_id: "readiness",
        definition_version: 1,
        correlation_ref: "correlation:1",
        causation_ref: "causation:1",
        last_projected_at: NOW,
        artifact_refs: ["artifact:1"],
        receipt_refs: [{ receipt_id: "receipt:owner", digest: "sha256:test" }],
        aggregate_receipt: { receipt_id: "receipt:aggregate" },
        control_availability: [{ action: "resume", authority: "operator", available: true }],
        controls: [],
        events: [{
          event_id: "event:run:1:1",
          sequence: 1,
          state: "completed",
          node_id: "node:1",
          summary: "Run completed.",
          occurred_at: NOW,
        }],
      }];
    },
  }, { clock: () => new Date(NOW) });
  const orchestrationResult = await orchestration.read({ callerId: "console", limit: 50 });
  assert.equal(orchestrationResult.events[0].receipt_ref, "receipt:aggregate");
  assert.deepEqual(orchestrationResult.events[0].evidence_refs, ["artifact:1", "receipt:owner"]);
});

test("inactive canonical owners remain explicit instead of projecting empty freshness", async () => {
  const service = createWorkflowActivityService({
    clock: () => new Date(NOW),
    sources: [
      createLifecycleTransitionActivitySource(null, { clock: () => new Date(NOW) }),
      createOrchestrationActivitySource(null, {
        available: false,
        clock: () => new Date(NOW),
      }),
    ],
  });
  const result = await service.list({ callerId: "console" });
  assert.equal(result.projection_status, "partial");
  assert.deepEqual(result.sources.map((entry) => entry.error_code), [
    "orchestration_runtime_not_active",
    "lifecycle_transition_not_active",
  ]);
});

test("runtime image carries the Workflow Activity contract bundle", () => {
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.match(
    dockerfile,
    /COPY --chown=node:node contracts\/workflow-activity \.\/contracts\/workflow-activity/,
  );
});

test("activity traverses all transition pages, binds positions and applies time before paging", async () => {
  const rows = Array.from({length: 101}, (_, i) => ({
    revision: {event_sequence: 1, source_revision: "revision:"+i},
    projection: {transition_id:"example:"+i, route_id:"prototype-to-delivery", correlation_id:"example",
      history: {truncated:false, entries:[{artifact_id:"event:"+i, artifact_kind:"gate-blocked",
        sequence:1, authority:{owner_ref:"wgcf"}, evidence_refs:[],
        recorded_at:new Date(Date.parse(NOW)-i*1000).toISOString()}]}},
  }));
  const adapter = createLifecycleTransitionActivitySource({ async list({cursor,limit}) {
    const index = Number(cursor ?? 0);
    return {transitions:rows.slice(index,index+limit),next_cursor:index+limit<rows.length?String(index+limit):null};
  }});
  const service = createWorkflowActivityService({sources:[adapter]});
  let cursor=null;
  const all=[];
  do {
    const page=await service.list({limit:8,cursor,window:true});
    assert.equal(validatePage(page),true,JSON.stringify(validatePage.errors));
    assert.equal(page.projection_status,"current");
    if (page.next_cursor) assert.equal(page.positions.at(-1),page.next_cursor);
    cursor=page.next_cursor;
    all.push(...page.events);
    assert.ok(all.length<=101);
  } while(cursor);
  assert.equal(new Set(all.map(e=>e.event_id)).size,101);
  const filters={start:all[100].occurred_at,end:all[98].occurred_at};
  const slice=await service.list({filters,window:true});
  assert.deepEqual(slice.events,all.slice(99));
  await assert.rejects(service.list({cursor:slice.positions[0]}),/invalid for this query/);
  await assert.rejects(service.list({filters:{start:NOW,end:NOW}}),/precede/);
  await assert.rejects(service.list({filters:{start:"2026-02-30T00:00:00Z"}}),/UTC/);
});

test("activity retains a long transition's earliest entry and invalidates cached summaries on revision change", async () => {
  let reads=0,revision=1;
  const adapter=createLifecycleTransitionActivitySource({async activitySnapshot({knownRevision}){
    if(knownRevision===revision)return {unchanged:true};
    reads++;
    return {revision,next_cursor:null,transitions:[{
      revision:{event_sequence:105,source_revision:"rev:"+revision},
      projection:{transition_id:"test",route_id:"prototype-to-delivery",correlation_id:"example",
        history:{truncated:false,entries:Array.from({length:105},(_,i)=>({
          artifact_id:"id:"+i,sequence:i+1,artifact_kind:"gate-blocked",authority:{owner_ref:"wgcf"},
          recorded_at:new Date(Date.parse(NOW)+i*1000).toISOString(),evidence_refs:[],
        }))}},
    }]};
  }});
  const s=createWorkflowActivityService({sources:[adapter]});
  const first=await s.list({limit:100});
  const second=await s.list({cursor:first.next_cursor});
  assert.equal(second.events.length,5);
  assert.ok(second.events.at(-1).event_id.endsWith("id:0"));
  assert.equal(reads,1);
  revision++;
  assert.equal((await s.list({limit:8})).events[0].source.revision,"rev:2");
  assert.equal(reads,2);
});

test("recent summaries defer evidence and an exact read preserves it", async () => {
  const service = createWorkflowActivityService({ sources: [source("alpha", [
    event("alpha:1", NOW, { evidence_refs: ["receipt:1"] }), event("alpha:2", NOW),
  ])] });
  const head = await service.list({ summary: true });
  assert.ok(head.events.every(row => !row.evidence_refs.length && !row.correlation_id));
  const detail = await service.list({ filters: { eventId: "alpha:1" } });
  assert.equal(validatePage(detail), true, JSON.stringify(validatePage.errors));
  assert.deepEqual(detail.events.map(row => row.evidence_refs), [["receipt:1"]]);
  assert.equal((await service.list({ filters: { eventId: "gone" } })).events.length, 0);
  await assert.rejects(service.list({ filters: { eventId: "" } }));
});

test("candidate windows advance over nonmatches, preserve receipts and bind their exact selection", async () => {
  const events = Array.from({length: 211}, (_,i) => event("alpha:" + String(i).padStart(3,"0"), NOW,
    i === 201 ? {receipt_ref:"receipt://LateToken"} : i === 209 ? {evidence_refs:["artifact://latetoken"]} : {}));
  const service = createWorkflowActivityService({sources:[source("alpha",events)]});
  const options = {literal:"latetoken",window:true,limit:25};
  const first = await service.list(options);
  assert.ok(validatePage(first),JSON.stringify(validatePage.errors));
  assert.deepEqual(first.events,[]);
  assert.ok(first.next_cursor);
  assert.deepEqual(first.positions,[]);
  for (const literal of [null,"changed"]) {
    await assert.rejects(service.list({...options,literal,cursor:first.next_cursor}),/invalid for this query/);
  }
  const second = await service.list({...options,cursor:first.next_cursor});
  assert.deepEqual(second.events,[]);
  const last = await service.list({...options,cursor:second.next_cursor});
  assert.deepEqual(last.events.map(e=>e.event_id),["alpha:201","alpha:209"]);
  assert.equal(last.next_cursor,null);
  const tail = await service.list({...options,cursor:last.positions[0]});
  assert.deepEqual(tail.events,[last.events[1]]);
  for (const literal of ["","a","ab c","x".repeat(129),{}]) {
    await assert.rejects(service.list({...options,literal}),/Invalid activity search/);
  }
  await assert.rejects(service.list({...options,summary:true}),/Invalid activity search/);
  await assert.rejects(service.list({...options,window:false}),/Invalid activity search/);
});
