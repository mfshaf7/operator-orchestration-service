import { HttpError } from "./errors.js";
import { sourceRevisionDigest } from "./console-source-authority.js";
import { decodePrototypeDeliveryTargetMarker } from "./delivery-ingress/prototype-adapter.js";
import { decodePrototypeDeliveryApplicationEvent } from "./delivery-ingress/prototype-event-codec.js";
import { assertPrototypeDeliveryApplicationEvent } from "./delivery-ingress/contracts.js";
import { assertPrototypeDeliveryApplicationEventIntegrity } from "./delivery-ingress/prototype-application-model.js";
import { decodeWorkDesignApplicationEvent } from "./work-design/application-event-codec.js";
import { assertWorkDesignApplicationEvent } from "./work-design/contracts.js";
import { assertWorkDesignApplicationEventIntegrity } from "./work-design/application-model.js";
import { decodeRefinementReceiptEvent, assertRefinementReceiptEvent } from "./refinement/receipt-event.js";
import { decodeDeliveryChangeEvent } from "./delivery-change/event-codec.js";
import { assertDeliveryChangeEvent } from "./delivery-change/contracts.js";
import { decodeDeliveryCloseoutEvent } from "./delivery-closeout/event-codec.js";
import { assertDeliveryCloseoutEvent } from "./delivery-closeout/contracts.js";

const areas = new Map([["Intake","intake"], ["Work Design","work-design"], ["Refinement","refinement"],
  ["Execution","execution-board"], ["PI Planning","pi-planning"], ["Work items","execution-board"]]);
const invalid = () => new HttpError(400, "delivery_activity_query_invalid", "Check the activity filters and page.");
const unavailable = () => new HttpError(503, "delivery_activity_unavailable", "Delivery activity could not be verified.");
const changed = () => new HttpError(409, "delivery_activity_changed", "Activity changed. Refresh the first page.");
function check(condition) { if (!condition) throw unavailable(); }
function access(error) {
  if ([401,403].includes(error?.statusCode)) throw new HttpError(error.statusCode, "delivery_activity_denied", "Activity access denied.");
}

function selection(query) {
  const recent = query.get("view") === "recent";
  const allowed = recent ? ["view","limit"] : ["view","limit","area","page","person","q","revision"];
  for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) throw invalid();
  if (recent) {
    if (query.get("limit") !== "8") throw invalid();
    return { offset:0, limit:8, q:"", area:"all", person:"all" };
  }
  const {view, limit, area, page, person, q, revision} = Object.fromEntries(query);
  if (view !== "history" || limit !== "20" || !/^(0|[1-9]\d{0,4})$/.test(page) ||
      (area !== "all" && !areas.has(area)) || !["all","mine"].includes(person) ||
      typeof q !== "string" || q.length > 128 || (page === "0" ? revision !== undefined : !/^sha256:[a-f0-9]{64}$/.test(revision))) throw invalid();
  return {offset:Number(page)*20, limit:20, q:q.trim().toLowerCase(), area, person, revision};
}

// A comment by a human, including a pasted receipt, is never an operator action.
function fromJournal(target, item, automation, marker) {
  const id = "delivery-" + target.recordId;
  const raw = item.comment;
  const ref = target.recordRef;
  const evidence = ref + "/activities/" + item.id;
  check(Number.isSafeInteger(item.id) && item.id > 0);
  const entry = (area, title, actor, time, review = false) =>
    ({area, title, operator:actor, actor, time, evidence, review});
  if (item.userRef !== automation || !/^OOS_/.test(raw)) {
    const title = item.type === "Activity::Comment" ? "Comment recorded" : item.version === 1 ? "Epic created" : "Epic updated";
    return {area:"Work items", title, time:item.createdAt, actor:item.userName || "OpenProject user", evidence};
  }
  if (raw.startsWith("OOS_WORK_DESIGN_APPLICATION_EVENT_V1 ")) {
    const e = assertWorkDesignApplicationEventIntegrity(assertWorkDesignApplicationEvent(decodeWorkDesignApplicationEvent(raw)));
    check(e.delivery_id === id && e.source_ref === ref);
    return entry("Work Design", e.event_type === "apply-completed" ? "Work Design applied" : "Work Design requested", e.operator_id, e.recorded_at);
  }
  if (raw.startsWith("OOS_REFINEMENT_RECEIPT_EVENT_V1 ")) {
    const e = assertRefinementReceiptEvent(decodeRefinementReceiptEvent(raw));
    check(e.target.delivery_ref === ref && e.target.readback_complete === true);
    return entry("Refinement", "Refinement applied", e.applied_by, e.applied_at);
  }
  if (raw.startsWith("OOS_PROTOTYPE_DELIVERY_APPLICATION_EVENT_V1 ")) {
    const e = assertPrototypeDeliveryApplicationEventIntegrity(assertPrototypeDeliveryApplicationEvent(decodePrototypeDeliveryApplicationEvent(raw)));
    check(marker && e.application_id === marker.application_id && e.source.record_ref === marker.source_record_ref &&
      e.source.packet_ref === marker.packet_ref && e.source.packet_digest === marker.packet_digest &&
      e.target.record_ref === ref && e.target.owner_repo === target.ownerRepo && e.target.record_version <= target.recordVersion);
    return entry("Intake", "Prototype handoff recorded", e.operator_decision.operator_id, e.receipt.recorded_at);
  }
  const closing = raw.startsWith("OOS_DELIVERY_CLOSEOUT_EVENT_V1 ");
  const e = closing ? assertDeliveryCloseoutEvent(decodeDeliveryCloseoutEvent(raw)) :
    assertDeliveryChangeEvent(decodeDeliveryChangeEvent(raw));
  check(e.delivery_id === id);
  const area = closing ? "Execution" : e.operation_type.includes("work_item") ? "Work items" :
    /(^|_)pi(_|$)/.test(e.operation_type) ? "PI Planning" : "Execution";
  const action = closing ? "Delivery closeout" : area === "PI Planning" ? "PI plan" :
    area === "Work items" ? "Work item change" : "Delivery change";
  const review = ["partial_failure","rejected"].includes(e.status);
  return entry(area, action + " " + (e.status === "partial_failure" ? "partially applied" : e.status),
    e.operator_id, e.occurred_at, review);
}

function present(target, event, operatorId) {
  const {area, title, actor, evidence, time} = event;
  check(typeof actor === "string" && actor.trim() && actor.length <= 256 &&
    typeof time === "string" && Number.isFinite(Date.parse(time)));
  const packageId = "delivery-" + target.recordId;
  const id = "activity-" + sourceRevisionDigest([target.recordRef,evidence]).slice(7);
  return {id, area, title, subject:"Epic #" + target.recordId + " - " + target.title,
    actor, time:new Date(time).toISOString(), mine:event.operator === operatorId, evidence,
    outcome:event.review ? "Needs review" : "Recorded",
    target: area === "Intake" ? {surfaceId:"intake",sourceId:packageId} :
      {surfaceId:areas.get(area),packageId,...(target.overview?.target_pi ? {planningIncrement:target.overview.target_pi} : {})}};
}

export function createDeliveryActivityReader({client, proposals, verify, clock}) {
  const pending = new Map();
  let retained;
  let epoch = 0;
  let lastDenial = 0;
  function invalidate(denied = false) {
    epoch++;
    if (denied) lastDenial = epoch;
    previous.clear();
    pending.clear();
    retained = undefined;
  }
  function assertCurrent(generation) {
    if (generation < lastDenial) throw new HttpError(403,"delivery_activity_denied","Activity access changed.");
    if (generation !== epoch) throw changed();
  }
  // Keep only rendered summaries for the current caller. An authorization
  // failure fences in-flight builds along with retained data.
  let previous = new Map();
  async function readTarget(target, context, automation, readProposal, deadline) {
    const events = [], seen = new Set();
    let partial = false, marker, total;
    try { marker = decodePrototypeDeliveryTargetMarker(target.description); }
    catch { partial = true; }
    for (let offset = 1; ; offset++) {
      if (offset > 20 || Date.now() > deadline) { partial = true; break; }
      const page = await client.listWorkDesignApplicationActivities({recordId:target.recordId, offset, pageSize:100});
      check(page.offset === offset && Array.isArray(page.items) && page.count === page.items.length &&
        Number.isSafeInteger(page.total) && page.total >= 0 && (total === undefined || total === page.total) &&
        ((page.collectionMode === "unpaged" && offset === 1 && page.total === page.count) ||
          (page.collectionMode === "paged" && page.pageSize === 100 && page.count === Math.min(100,page.total - seen.size))));
      total = page.total;
      for (const item of page.items) {
        check(!seen.has(item.id));
        seen.add(item.id);
        try { events.push(present(target,fromJournal(target,item,automation,marker),context.operatorId)); }
        catch { partial = true; }
      }
      if (seen.size === total) break;
    }
    if (marker && events.filter(e => e.area === "Intake").length !== 1) {
      partial = true;
      for (let i=events.length-1;i>=0;i--) if (events[i].area === "Intake") events.splice(i,1);
    }
    if (!marker && target.originIdeaRef) {
      try {
        check(readProposal && marker !== undefined && /^idea-[1-9]\d*$/.test(target.originIdeaRef));
        const {data, reason} = await verify(target,context.callerId,context.correlationId,{target,source_kind:"proposal"},readProposal);
        // Missing historical evidence is different from an incomplete read.
        // Reuse a fully checked journal, but continue to withhold the total.
        if (reason === "link-only") return {events, partial:true, handoff:true, reusable:!partial};
        check(data?.source_ref === "openproject://work_packages/" + target.originIdeaRef.slice(5) && data.receipt_ref);
        const event = await proposals.handoffEvent(target.originIdeaRef,data.receipt_ref,data.packet_ref);
        check(event && event.actor.kind === "operator");
        events.push(present(target,{area:"Intake", title:"Proposal handoff recorded", operator:event.actor.id,
          actor:event.actor.id, evidence:data.receipt_ref, time:event.occurred_at},context.operatorId));
      } catch (error) { access(error); partial = true; }
    }
    return {events, partial, handoff: Boolean(marker || target.originIdeaRef)};
  }

  async function collect(context, stamp, automation, key, generation) {
    const next = new Map();
    const prefix = [context.callerId,context.operatorId,automation];
    const reuse = target => {
      const proof = sourceRevisionDigest([...prefix,target.recordId,target.recordVersion,target.updatedAt,
        target.originIdeaRef ? stamp.proposals : null]);
      const prior = previous.get(proof);
      const age = clock().getTime()-prior?.time;
      return {proof, previous: Number.isSafeInteger(target.recordVersion) && target.updatedAt &&
        age >= 0 && age < 300_000 ? prior : null};
    };
    const deadline = Date.now()+9000;
    const events = [], seen = new Set();
    let partial = false, completeRead = true, verified = 0, bytes = 0, handoffs = 0;
    outer: for (let page=1; page<=Math.ceil(stamp.delivery.total/25); page++) {
      assertCurrent(generation);
      if (Date.now() > deadline) { partial = true; completeRead = false; break; }
      const result = await client.listDeliveryRegisterPage({scope:"history", activityIndex:true, limit:25, page});
      check(result.page.number === page && result.page.total === stamp.delivery.total && result.targets.length <= 25);
      check(result.page.has_more === (page*25 < stamp.delivery.total));
      for (const root of result.targets) {
        check(Number.isSafeInteger(root.recordId) && root.recordId > 0 && !seen.has(root.recordId) &&
          root.recordRef === "openproject://work_packages/" + root.recordId && root.title?.trim() && root.title.length <= 512);
        seen.add(root.recordId);
      }
      const ids = result.targets.filter(t=>!reuse(t).previous).map(t => t.originIdeaRef).filter(v => /^idea-[1-9]\d*$/.test(v));
      let readProposal;
      try { if (ids.length) readProposal = await proposals.intakePageReader(ids); }
      catch(error) { access(error); partial = true; completeRead = false; }
      for (let start = 0; start < result.targets.length; start+=3) {
        assertCurrent(generation);
        if (Date.now() > deadline) { partial = true; completeRead = false; break outer; }
        const batch = await Promise.allSettled(result.targets.slice(start,start+3).map(async target => {
          const cached = reuse(target);
          const entry = cached.previous ?? {time:clock().getTime(),
            value:await readTarget(target,context,automation,readProposal,deadline)};
          if (!entry.value.partial || entry.value.reusable) next.set(cached.proof,entry);
          return entry.value;
        }));
        for (const row of batch) if (row.status === "rejected") access(row.reason);
        for (const row of batch) {
          if (row.status === "rejected") { partial = true; completeRead = false; continue; }
          if (row.value.partial && !row.value.reusable) completeRead = false;
          verified++;
          if (row.value.handoff) handoffs++;
          partial ||= row.value.partial;
          for (const event of row.value.events) {
            bytes += Buffer.byteLength(JSON.stringify(event));
            if (bytes > 12*1024*1024) { partial = true; completeRead = false; break outer; }
            events.push(event);
          }
        }
      }
    }
    if (seen.size && !verified || partial && !events.length) throw unavailable();
    if (sourceRevisionDigest(await client.probeIntakeSources()) !== sourceRevisionDigest(stamp)) throw changed();
    events.sort((a,b) => b.time.localeCompare(a.time) || a.id.localeCompare(b.id));
    check(new Set(events.map(e => e.id)).size === events.length);
    const revision = sourceRevisionDigest([key,events]);
    const snapshot = {key, revision, events, partial, handoffs, at:clock().getTime()};
    assertCurrent(generation);
    // Carry verified rows forward even if a slow cold scan hit its deadline.
    // Only the next scope-checked page may select them, and only by revision.
    previous = next;
    if (completeRead && verified === stamp.delivery.total) retained = snapshot;
    return snapshot;
  }

  async function read(context) {
    const generation = epoch;
    const {q,area,person,offset,limit,revision} = selection(context.query);
    try {
      check(client && context.callerId && context.operatorId);
      const results = await Promise.allSettled([client.probeIntakeSources(),client.getWorkDesignAutomationUserRef()]);
      for (const item of results) if (item.status === "rejected") access(item.reason);
      assertCurrent(generation);
      const [stamp,automation] = results.map(item => item.value);
      check(/^\/api\/v3\/users\/[1-9]\d*$/.test(automation) && Number.isSafeInteger(stamp?.delivery?.total) && stamp.delivery.total >= 0);
      const key = sourceRevisionDigest([context.callerId,context.operatorId,automation,stamp]);
      const age = clock().getTime() - retained?.at;
      let snapshot = retained;
      if (snapshot?.key !== key || !(age >= 0 && age < 60_000)) {
        if (!pending.has(key)) {
          const job = collect(context,stamp,automation,key,generation).finally(() => {
            if (pending.get(key) === job) pending.delete(key);
          });
          pending.set(key,job);
        }
        snapshot = await pending.get(key);
        assertCurrent(generation);
      }
      if (revision && snapshot.revision !== revision) throw changed();
      const rows = [];
      let skipped = 0;
      for (const event of snapshot.events) {
        if ((area !== "all" && event.area !== area) || (person === "mine" && !event.mine) ||
            (q && !(event.subject+" "+event.title).toLowerCase().includes(q))) continue;
        if (skipped++ < offset) continue;
        rows.push(event);
        if (rows.length > limit) break;
      }
      if (offset && !rows.length) throw changed();
      return {schema_version:1, workflow_id:"delivery-activity", mutation_authority:"none",
        projected_at:new Date(snapshot.at).toISOString(), revision:snapshot.revision, offset, limit,
        handoff_total:snapshot.partial ? null : snapshot.handoffs,
        partial:snapshot.partial, more:rows.length > limit, events:rows.slice(0,limit)};
    } catch (error) {
      if (generation === epoch && [401,403].includes(error?.statusCode)) invalidate(true);
      else if (generation === epoch && error?.statusCode !== 409) {
        retained = undefined;
        previous.clear();
      }
      access(error);
      if (error?.statusCode === 409) throw error;
      throw unavailable();
    }
  }
  return Object.assign(read, { invalidate });
}
