import { createDeliveryActivityReader } from "./delivery-activity-reader.js";
import { createIntakeRegister } from "./delivery-intake-register.js";
import { HttpError } from "./errors.js";
import { decodePrototypeDeliveryTargetMarker } from "./delivery-ingress/prototype-adapter.js";

const MAX_TARGETS = 512;
const PAGE_LIMIT = 20;
const MAX_HISTORY = 200;
const iso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const unavailable = () => ({ state: "unavailable", detail: "Owner evidence could not be verified. Retry the original owner read.", data: null });

// Read composition only. Each workflow retains its original identity, trusted
// activity checks and authorization. No history result grants command eligibility.
export function createDeliveryHistoryReader({
  intakeOptions, openProjectClient,
  deliveryService: delivery, prototypeDeliveryApplicationService: prototype, proposalWorkflowService: proposals,
  workDesignService: design, refinementService: refinement,
  deliveryCloseoutService: closeout, clock = () => new Date(),
}) {
  async function intakeForTarget(target, callerId, correlationId, observed = null, readProposal = null) {
    const ref = `openproject://work_packages/${target.recordId}`;
    if (target.recordRef !== ref) throw new HttpError(502, "delivery_history_target_mismatch", "Delivery target identity is inconsistent.");
    const native = observed ?? await prototype.readTarget({ recordId: target.recordId, callerId, correlationId });
    if (native.target.recordRef !== ref) throw new HttpError(502, "delivery_history_target_mismatch", "Owner read returned a different Delivery target.");
    if (native.source_kind === "prototype") {
      const app = native.application;
      if (!app) return { state: "unavailable", detail: "The target exists, but its original trusted application receipt is unavailable.", data: null };
      if (app.target.record_ref !== ref) {
        throw new HttpError(502, "delivery_history_intake_mismatch", "Intake receipt does not bind the current target.");
      }
      return { state: "current", detail: "Original native Prototype application and target receipt.", data: {
        source_id: app.ingress_id, source_kind: "prototype", source_ref: app.source.record_ref,
        source_version: app.source.record_version, packet_ref: app.source.packet_ref,
        delivery_id: `delivery-${target.recordId}`, target_ref: ref, title: target.title,
        owner_repo: app.target.owner_repo, state: "consumed", custody: app.source.custody,
        receipt_ref: app.receipt.receipt_ref, receipt_digest: app.receipt.content_digest,
        recorded_at: app.receipt.recorded_at, actor: app.operator_decision.operator_id,
        evidence_refs: [app.receipt.custody.uri, app.source.baseline_ref, app.source.packet_ref],
      } };
    }
    if (native.source_kind === "proposal") {
      if (!/^idea-[1-9]\d*$/.test(target.originIdeaRef)) return unavailable();
      const request = { callerId, correlationId, proposalId: target.originIdeaRef };
      const {projection, event} = readProposal
        ? {projection: await readProposal(target.originIdeaRef)}
        : proposals.getIntakeEvidence ? await proposals.getIntakeEvidence(request)
          : {projection: await proposals.getProjection(request)};
      if (!projection) return unavailable();
      const source = "openproject://work_packages/" + target.originIdeaRef.slice(5);
      const handoff = projection.handoff;
      if (projection.record_ref !== source || (projection.proposal_id && projection.proposal_id !== target.originIdeaRef) ||
          (projection.delivery_ref && projection.delivery_ref !== ref) ||
          (handoff.target_record_ref && handoff.target_record_ref !== ref)) {
        return { ...unavailable(), reason: "conflict", detail: "The source and Delivery item disagree." };
      }
      // A reciprocal link proves identity only. It cannot attest a transfer.
      if (projection.delivery_ref === ref && !projection.route && handoff.state === "not-requested" &&
          !handoff.packet_ref && !handoff.target_record_ref && !handoff.target_receipt_ref) {
        return { ...unavailable(), reason: "link-only", linked_proposal_ref: source,
          detail: "Both records link to each other. No applied handoff receipt is recorded." };
      }
      if (projection.route?.target !== "delivery" || handoff.target_record_ref !== ref ||
          handoff.state !== "applied" || !handoff.target_receipt_ref || !handoff.packet_ref) {
        return { state: "unavailable", detail: "Proposal backlink exists, but its exact applied handoff receipt is not available.", data: null };
      }
      const custody = projection.route.source_custody;
      if (!["resolved", "not-required"].includes(custody?.repository_gate_state)) {
        return { state: "unavailable", detail: "The Proposal handoff custody cannot be verified against this target.", data: null };
      }
      return { state: "current", detail: "Original applied Proposal handoff and reciprocal Delivery target.", data: {
        source_id: projection.handoff.packet_ref, source_kind: "proposal", source_ref: projection.record_ref,
        source_version: "not-projected", packet_ref: projection.handoff.packet_ref,
        delivery_id: `delivery-${target.recordId}`, target_ref: ref, title: target.title,
        owner_repo: custody.owner, state: "consumed", custody,
        receipt_ref: projection.handoff.target_receipt_ref, receipt_digest: null,
        // Only the original matching event can supply these two facts.
        recorded_at: event?.occurred_at ?? null, actor: event?.actor.id ?? null, evidence_refs: [projection.handoff.packet_ref, projection.handoff.target_receipt_ref],
      } };
    }
    return { state: "not-recorded", detail: "This target has no retained Proposal or Prototype ingress binding.", data: null };
  }

  async function collectIntake({ callerId, correlationId, cursor = null, limit = PAGE_LIMIT, page: requestedPage = null, deliveryId = null, search = "", scope = "history" }) {
    const size = Number(limit);
    if (!Number.isSafeInteger(size) || size < 1 || size > PAGE_LIMIT ||
        (cursor !== null && !/^after:[1-9][0-9]*$/.test(cursor)) ||
        (requestedPage !== null && (!Number.isSafeInteger(Number(requestedPage)) || Number(requestedPage) < 1 || Number(requestedPage) > 100000)) ||
        (deliveryId !== null && !/^delivery-[1-9][0-9]*$/.test(deliveryId)) ||
        (deliveryId !== null && (requestedPage !== null || search !== "")) ||
        (search !== "" && requestedPage === null) || !["history", "operating"].includes(scope) ||
        (scope === "operating" && (requestedPage === null || deliveryId !== null)) ||
        (cursor !== null && (requestedPage !== null || deliveryId !== null)) || typeof search !== "string" || search.length > 200) {
      throw new HttpError(400, "delivery_intake_page_invalid", "Intake requires limit1-20 and an optional after:<target-id> cursor.");
    }
    if (!prototype?.listTargets || !prototype.readTarget) {
      throw new HttpError(503, "delivery_history_owner_unavailable", "The native Delivery ingress reader is unavailable.");
    }
    const bounded = requestedPage !== null || deliveryId !== null;
    if (bounded && !prototype.listTargetPage) throw new HttpError(503, "delivery_history_owner_unavailable", "The native paged target reader is unavailable.");
    const collection = bounded ? await prototype.listTargetPage({ limit: deliveryId ? 1 : size,
      page: deliveryId ? 1 : Number(requestedPage), scope, search, recordId: deliveryId ? Number(deliveryId.slice(9)) : null }) : null;
    const targets = collection ? collection.targets : await prototype.listTargets();
    if (!Array.isArray(targets) || targets.length > MAX_TARGETS) throw new HttpError(502, "delivery_intake_bound_exceeded", "Delivery target inventory exceeds its bounded reader.");
    if (scope === "operating" && targets.some(target => ["done", "retired"].includes(target.status))) {
      throw new HttpError(502, "delivery_intake_scope_invalid", "The owner returned Intake evidence outside current Delivery work.");
    }
    if (deliveryId && (targets.length !== 1 || targets[0].recordRef !== `openproject://work_packages/${deliveryId.slice(9)}`)) {
      throw new HttpError(404, "delivery_not_found", "The exact package is not in Workspace Delivery ART.");
    }
    const seen = new Set();
    const candidates = targets.filter((target) => {
      if (!Number.isSafeInteger(target.recordId) || target.recordId < 1 || seen.has(target.recordId)) {
        throw new HttpError(502, "delivery_intake_identity_invalid", "Duplicate or invalid Delivery target identity.");
      }
      seen.add(target.recordId);
      return Boolean(decodePrototypeDeliveryTargetMarker(target.description) || target.originIdeaRef);
    }).sort((a, b) => a.recordId - b.recordId);
    const after = cursor ? Number(cursor.slice(6)) : 0;
    const remaining = candidates.filter((t) => t.recordId > after);
    const page = remaining.slice(0, size);
    const sources = [];
    const issues = [];
    // Bound owner concurrency; do not turn visible-page polling into a scan of
    // every workflow application for every initiative.
    for (let index = 0; index < page.length; index += 3) {
      const batch = page.slice(index, index + 3);
      const results = await Promise.allSettled(batch.map((target) => {
        // The owner collection already validated current project/type/parent
        // scope and supplied this target snapshot. A Proposal needs its fresh
        // reciprocal owner projection, not another target read and schema form.
        // Prototype rows still reread their trusted application activity.
        const observed = decodePrototypeDeliveryTargetMarker(target.description)
          ? null : { target, source_kind: "proposal", application: null };
        return intakeForTarget(target, callerId, correlationId, observed);
      }));
      for (let i = 0; i < results.length; i++) {
        const result = results[i], target = batch[i];
        if (result.status === "rejected" && [401,403].includes(result.reason?.statusCode)) {
          throw new HttpError(result.reason.statusCode, "intake_denied", "Intake access denied.");
        }
        if (deliveryId && result.status === "rejected" && result.reason?.statusCode !== 404) {
          throw new HttpError(503, "intake_unavailable", "The original receipt could not be checked.");
        }
        if (result.status === "fulfilled" && result.value.state === "current") sources.push(result.value.data);
        else {
          const issue = result.status === "fulfilled" ? result.value : unavailable();
          issues.push({ target_ref: target.recordRef, state: "unavailable", detail: issue.detail,
            ...(issue.reason ? {reason: issue.reason} : {}),
            ...(issue.linked_proposal_ref ? {linked_proposal_ref: issue.linked_proposal_ref} : {}) });
        }
      }
    }
    return { schema_version: 1, workflow_id: "delivery-intake-sources", sources, issues,
      next_cursor: !bounded && remaining.length > size ? `after:${page.at(-1).recordId}` : null,
      ...(collection ? { page: collection.page, inspected_target_refs: targets.map(target => target.recordRef) } : {}),
      coverage: { state: issues.length ? "partial" : "current", detail: "Target-backed native ingress only. Unapplied ideas remain with Proposal or Prototype; absent proof is never a successful consumption." },
      projected_at: clock().toISOString() };
  }

  async function readHistory({ deliveryId, callerId, correlationId, activityPage = 1, activityLimit = 25 }) {
    if (!Number.isSafeInteger(activityPage) || activityPage < 1 || activityPage > 100000 || !Number.isSafeInteger(activityLimit) || activityLimit < 1 || activityLimit > 50) {
      throw new HttpError(400,"delivery_activity_page_invalid","Activity requires page1 or later and limit1-50.");
    }
    const match = /^delivery-([1-9][0-9]*)$/.exec(deliveryId);
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw new HttpError(400, "delivery_history_id_invalid", "An exact Delivery initiative is required.");
    const recordId = Number(match[1]), sourceRef = `openproject://work_packages/${recordId}`;
    // The exact target reader also checks project/type/parent boundaries.
    let target;
    if (delivery?.readDeliveryHistoryTarget) target = await delivery.readDeliveryHistoryTarget({deliveryId,callerId,correlationId});
    else {
      if (!prototype?.readTarget || !delivery?.getDeliveryExecutionSummary) throw new HttpError(503,"delivery_history_owner_unavailable","Native Delivery target reader is unavailable.");
      const scope = await delivery.getDeliveryExecutionSummary({deliveryId,callerId,correlationId,includeDone:true,includeParked:true});
      if (scope?.delivery_record_ref !== sourceRef) throw new HttpError(404,"delivery_not_found","The exact target is not in Workspace Delivery ART.");
      target = (await prototype.readTarget({recordId,callerId,correlationId})).target;
    }
    if (target.recordRef !== sourceRef) throw new HttpError(502,"delivery_history_target_mismatch","Owner returned a different target.");
    const requests = {
      intake: () => intakeForTarget(target, callerId, correlationId),
      work_design: () => design.project({ callerId, correlationId, packageId: `delivery-package:${recordId}`, sourceRef }),
      refinement: () => refinement.readHistory
        ? refinement.readHistory({callerId,correlationId,packageId:`delivery-package:${recordId}`,sourceRef})
        : refinement.project({ callerId, correlationId, packageId: `delivery-package:${recordId}`, sourceRef }),
      closeout: () => closeout.getProjection({ callerId, correlationId, deliveryId }),
    };
    const [results, activityResult] = await Promise.all([
      Promise.allSettled(Object.values(requests).map((read) => read())),
      Promise.resolve().then(() => delivery.getDeliveryActivityPage({deliveryId,page:activityPage,limit:activityLimit})).then(value => ({value}), () => ({value:null})),
    ]);
    const sections = {}, events = [];
    for (const [index, key] of Object.keys(requests).entries()) {
      const result = results[index];
      if (result.status === "rejected") { sections[key] = unavailable(); continue; }
      if (key === "intake") {
        const {state, detail, data: entry} = result.value;
        sections[key] = {state, detail, data:entry};
        if (entry?.recorded_at) events.push(event(entry.source_id, "Intake consumed", entry.recorded_at, entry.actor, entry.receipt_ref, [entry.target_ref, ...entry.evidence_refs], "ok"));
        continue;
      }
      const value = result.value;
      const ref = key === "closeout" ? value.record_ref : key === "work_design" ? value.source?.ref : value.source_ref ?? value.packet?.source?.source_ref;
      if (ref !== sourceRef) { sections[key] = unavailable(); continue; }
      const history = key === "closeout" ? value.outcome_history : value.history;
      if (!Array.isArray(history)) { sections[key] = unavailable(); continue; }
      let records = history.slice(0,MAX_HISTORY).map((item) => historyRecord(key, item, sourceRef));
      if (records.some((item) => item === null)) { sections[key] = unavailable(); continue; }
      if(key==="refinement"&&Array.isArray(value.records))records=[...records,...value.records.filter(item=>!records.some(run=>run.id===item.id))];
      const total=records.length+Math.max(0,history.length-MAX_HISTORY);
      records=records.slice(0,MAX_HISTORY);
      sections[key] = { state: value.partial ? "partial" : "current", detail: value.partial ? "Only part of the original owner evidence could be read. Verified retained records remain visible; retry to refresh coverage." : records.length === 0 ? "No retained native workflow records were returned. The item may have been created or changed through another route; inspect its OpenProject activity." : total > MAX_HISTORY ? "Latest200 original owner records; older owner history is outside this bounded projection." : "Original retained owner history. Trusted OpenProject receipt-event digests remain distinct from durable run receipt digests.", data: {
        state: key === "work_design" ? value.state : key === "refinement" ? value.latest_run?.state ?? "not-recorded" : value.package?.status,
        source_ref: sourceRef, records, total_records: total, truncated: total > MAX_HISTORY,
      } };
      events.push(...records.filter((item) => iso(item.at)).map((item) => event(item.id, item.title, item.at, item.actor, item.receipt_ref, item.evidence_refs, item.tone)));
    }
    events.sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
    const activity = activityProjection(activityResult.value,sourceRef,activityPage,activityLimit);
    return { schema_version: 1, workflow_id: "delivery-package-history", delivery_id: deliveryId,
      record_ref: sourceRef, package: { title: target.title, status: target.status, owner_repo: target.ownerRepo },
      sections, events: events.slice(0, MAX_HISTORY), event_count: events.length, activity,
      history_state: activity.state === "unavailable" || Object.values(sections).some((s) => ["unavailable","partial"].includes(s.state)) ? "partial" : "current",
      mutation_authority: "none", projected_at: clock().toISOString() };
  }
  const activity = createDeliveryActivityReader({ client: openProjectClient, proposals, verify: intakeForTarget, clock });
  const register = createIntakeRegister({ ...intakeOptions, prototype, proposals, verify: intakeForTarget, clock,
    onInvalidate: activity.invalidate });
  async function readActivity(request) {
    try { return await activity(request); }
    catch (error) {
      if ([401,403].includes(error.statusCode)) register.invalidate(true);
      throw error;
    }
  }
  async function readIntake(request) {
    try {
      const result = await collectIntake(request);
      if (request.deliveryId) register.observeExact(request, result.sources[0] ?? null,
        !result.sources.length && !result.issues.length, result.issues[0]?.linked_proposal_ref);
      return result;
    } catch (error) {
      if ([401,403].includes(error.statusCode)) {
        register.invalidate(true);
        throw new HttpError(error.statusCode, "intake_denied", "Intake access denied.");
      }
      if (request.deliveryId && error.statusCode === 404) register.observeExact(request, null, true);
      throw error;
    }
  }
  return { readActivity, readIntake, readHistory, readRegister: register.read, invalidateIntake: register.invalidate };
}

function activityProjection(page, ref, number, limit) {
  const empty = {state:"unavailable",detail:"OpenProject item activity could not be read. Workflow receipts remain independently available.",items:[],page:number,limit,total:0,has_more:false};
  if (!page || !Array.isArray(page.items) || page.items.length > limit || !Number.isSafeInteger(page.total) || page.total < page.items.length || (page.offset!==undefined && page.offset!==number) || (page.pageSize!==undefined && page.pageSize!==limit)) return empty;
  const text = value => typeof value === "string" ? value.replace(/<[^>]*>/g," ").replace(/&(?:nbsp|amp|lt|gt|quot);/g," ").replace(/\s+/g," ").trim().slice(0,2000) : "";
  const items = page.items.map(item => {
    if (!Number.isSafeInteger(item.id) || item.id < 1 || !iso(item.createdAt)) return null;
    const comment = /^OOS_[A-Z_]+_V[0-9]+ /.test(item.comment ?? "") ? "Structured owner evidence recorded; inspect the original workflow receipt." : text(item.comment);
    return {event_id:`${ref}/activities/${item.id}`,title:item.type==="Activity::Comment" ? "Comment recorded" : item.version===1 ? "Item created" : "Item changed",
      occurred_at:item.createdAt,actor:text(item.userName) || item.userRef || "Actor not projected",detail:[...(item.details ?? []).map(text),comment].filter(Boolean).join(" · ").slice(0,2000) || "Original OpenProject activity; no change description was returned.",
      receipt_ref:null,evidence_refs:[`${ref}/activities/${item.id}`],tone:"info"};
  });
  if (items.some(item => item === null) || new Set(items.map(item=>item.event_id)).size !== items.length) return empty;
  return {state:"current",detail:"Original OpenProject creation, edit and comment activity for this exact item. Native workflow receipts are shown separately. Page controls expose the remaining activity.",items,page:number,limit,total:page.total,has_more:number*limit<page.total};
}

function event(id, title, at, actor, receipt, refs, tone) {
  return { event_id: id, title, occurred_at: at, actor: actor ?? "owner not projected",
    receipt_ref: receipt, evidence_refs: refs.filter((x) => typeof x === "string"), tone };
}

function historyRecord(kind, item, targetRef) {
  if (kind === "work_design") {
    if (item.target?.delivery_ref !== targetRef || !item.application_id || !item.receipt?.ref) return null;
    return { id: item.application_id, title: "Work Design applied", state: item.status, at: item.applied_at,
      actor: item.applied_by, receipt_ref: item.receipt.ref, digest: item.receipt.digest,
      evidence_refs: [targetRef, ...item.target.created_refs, ...item.target.updated_refs, ...item.target.reused_refs], tone: "ok" };
  }
  if (kind === "refinement") {
    if (!item.run_id) return null;
    const receipt = item.receipt;
    if (receipt && receipt.target.delivery_ref !== targetRef) return null;
    return { id: item.run_id, title: `Refinement ${item.state}`, state: item.state, at: receipt?.applied_at ?? item.updated_at,
      actor: receipt?.applied_by ?? null, receipt_ref: receipt?.receipt_ref ?? null, digest: receipt?.receipt_digest ?? null,
      evidence_refs: [targetRef, ...(receipt ? [receipt.source_work_design_receipt_id, ...receipt.target.created_refs, ...receipt.target.updated_refs, ...receipt.target.reused_refs] : [])],
      tone: item.state === "completed" ? "ok" : item.state === "failed" ? "danger" : "info" };
  }
  if (item.delivery_id !== `delivery-${targetRef.split("/").at(-1)}` || !item.event_id) return null;
  return { id: item.event_id, title: `Delivery closeout ${item.status}`, state: item.status, at: item.occurred_at,
    actor: item.operator_id, receipt_ref: item.receipt?.ref ?? null, digest: item.receipt?.digest ?? null,
    evidence_refs: [targetRef, item.outcome_ref].filter(Boolean), tone: item.status === "applied" ? "ok" : ["failed", "rejected"].includes(item.status) ? "danger" : "info" };
}
