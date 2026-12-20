import { createHash } from "node:crypto";
import { HttpError } from "../errors.js";

const PAGE_SIZE = 25;
const SCAN_PAGES = 4;
const SUMMARY_SIZE = PAGE_SIZE * SCAN_PAGES;
const DELIVERY_STATUSES = new Set(["new", "ready", "in-progress", "blocked", "done", "parked", "retired"]);

// Match the complete source before taking a one-character lookahead for the
// 240-character card. Exact records and the original workflow remain untouched.
function excerpt(text) {
  const value = text?.replace(/\s+/g, " ").trim() ?? null;
  if (!value || value.length <= 240) return value;
  // Include a whole non-space character so a second trim preserves the overflow marker.
  const lookahead = value[240] === " " ? 241 : 240;
  const end = lookahead + (/[\uD800-\uDBFF]/.test(value[lookahead]) ? 2 : 1);
  return value.slice(0, end);
}

function registerProjection(projection) {
  return {
    ...projection,
    body: excerpt(projection.body),
    decision_notes: excerpt(projection.decision_notes),
    triage_summary: excerpt(projection.triage_summary),
  };
}
const RECORD_STATUSES = ["captured", "triaged", "parked", "done", "retired", "ready-to-route", "waiting-on-repository", "waiting-on-source"];
const STATUS_GROUPS = {
  "non-retired": RECORD_STATUSES.filter(status => status !== "retired"),
  review: ["captured", "triaged", "ready-to-route"],
  waiting: ["waiting-on-repository", "waiting-on-source"],
};
const STATUSES = new Set(["all", ...RECORD_STATUSES, ...Object.keys(STATUS_GROUPS)]);
const INGRESS = new Set(["all", "console", "agent", "api", "system"]);
const invalid = () => new HttpError(400, "proposal_register_query_invalid", "Select valid Proposal search, filters and continuation.");
const changed = () => new HttpError(409, "proposal_register_changed", "The proposal list changed. Refresh the first page before continuing.");

function selectorOf({ query = "", status = "all", ingress = "all" } = {}) {
  if (typeof query !== "string" || query.length > 200 || !STATUSES.has(status) || !INGRESS.has(ingress)) throw invalid();
  return { query: query.trim().toLowerCase(), status, ingress };
}
function binding(selector) { return createHash("sha256").update(JSON.stringify(selector)).digest("hex"); }
function cursorOf(cursor, selector) {
  if (cursor == null || cursor === "") return { page: 1, index: 0, total: null, anchor: null, sparse: false };
  if (typeof cursor !== "string" || cursor.length > 600 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  let value;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { throw invalid(); }
  const stamped = value?.revision !== undefined;
  if (stamped && (selector.view !== "summary" || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision))) throw invalid();
  const keys = stamped ? "anchor,index,page,revision,selector,sparse,total" : "anchor,index,page,selector,sparse,total";
  if (!value || Object.keys(value).sort().join() !== keys || value.selector !== binding(selector) ||
      typeof value.sparse !== "boolean" || !Number.isSafeInteger(value.page) || value.page < 1 || value.page > 10000000 || !Number.isSafeInteger(value.index) || value.index < 0 || value.index >= PAGE_SIZE ||
      !Number.isSafeInteger(value.total) || value.total < 0 || (value.anchor !== null && !/^idea-[1-9][0-9]*$/.test(value.anchor)) || (value.index > 0 && !value.anchor)) throw invalid();
  return value;
}
function encodeCursor(value, selector) { return Buffer.from(JSON.stringify({ ...value, selector: binding(selector) })).toString("base64url"); }

function stateOf(p, deliveryLink) {
  if (p.projection_state !== "current") return "waiting-on-source";
  if (p.delivery_ref) {
    if (p.status === "implemented") return "done";
    if (deliveryLink?.sourceState === "unavailable") return "waiting-on-source";
    return deliveryLink?.status === "retired" ? "retired" : "done";
  }
  if (p.handoff.state === "applied" || ["implemented", "rejected"].includes(p.status)) return "done";
  if (["captured", "triaged", "parked"].includes(p.status)) return p.status;
  return p.route?.source_custody.repository_gate_state === "pending" || p.repository_resolution_history_pending === true
    ? "waiting-on-repository" : "ready-to-route";
}
// Search each complete text field once, even when the linked outcome
// has several possible labels. Never match a phrase across two fields.
function searchSelection(selector) {
  const query = selector.query.replace(/\s+/g, " ");
  const textMatches = new WeakMap();
  const includes = value => typeof value === "string" &&
    (query.includes(" ") ? value.replace(/\s+/g, " ") : value).toLowerCase().includes(query);
  return function matches(p, status, linkedStatus = null) {
    if (selector.status !== "all" && !(STATUS_GROUPS[selector.status]?.includes(status) ?? status === selector.status) ||
        selector.ingress !== "all" && p.source.ingress !== selector.ingress) return false;
    if (!query) return true;
    if (!textMatches.has(p)) {
      const gate = p.route?.source_custody;
      textMatches.set(p, [p.proposal_id, p.record_ref, p.title, p.body, p.triage_summary, p.decision_notes, p.record_version,
        p.source.ingress === "console" ? "Console-created" : p.source.ingress + "-fed",
        "Workspace Proposals", p.route?.target ?? "Not decided", p.route?.rationale,
        gate?.owner, gate?.source_ref, gate?.rationale, gate?.repository_mode, gate?.repository_gate_state].some(includes));
    }
    if (textMatches.get(p) || includes(status)) return true;
    switch (status) {
      case "retired": return includes("Delivery retired");
      case "done": return p.status !== "implemented" && Boolean(linkedStatus) &&
        !["done", "retired"].includes(linkedStatus) && includes("In Delivery");
      case "ready-to-route": return includes("Handoff review");
      case "waiting-on-repository": return includes("Waiting on repository") ||
        includes(p.repository_resolution_history_pending ? "Confirm repo" : "Repo needed");
      case "waiting-on-source": return includes("Needs source") || includes("Waiting on source");
      default: return false;
    }
  };
}

// Summary reads do not expand Delivery children or grant mutation authority.
// Only a persisted repository acknowledgement requires a journal check.
export function createProposalRegisterReader({ openProjectClient, projectRecord, ingressOf }) {
  return async function readRegister({ cursor = null, view = null, callerId = null, countsOnly = false, first = null, includeCounts = false, ...input } = {}) {
    const selector = selectorOf(input);
    // Only the initial unfiltered register has two independent positions.
    // Later row pages and total windows retain their original caller-bound cursors.
    const opening = first !== null;
    if (opening && (!["25","50","100"].includes(first) || cursor !== null || view !== null ||
        selector.query || selector.status !== "all" || selector.ingress !== "all") ||
        includeCounts && !opening) throw invalid();
    const rowLimit = opening ? Number(first) : PAGE_SIZE;
    const digest = view === "digest";
    const combined = view === "search" || includeCounts;
    if (countsOnly && (!combined || !cursor)) throw invalid();
    let countsUnavailable = false;
    const overview = view === "overview" || digest;
    // A status selection narrows the visible rows. The cards always cover
    // every status in the same text and ingress scope.
    const matches = searchSelection(combined ? { ...selector, status: "all" } : selector);
    const selected = status => selector.status === "all" ||
      (STATUS_GROUPS[selector.status]?.includes(status) ?? selector.status === status);
    const summary = view === "summary";
    if (view !== null && !overview && !summary && !combined || (overview || summary) && selector.status !== "all" ||
        overview && (selector.query || selector.ingress !== "all")) throw invalid();
    const cursorScope = { ...selector, view, callerId };
    const position = cursorOf(cursor, cursorScope), records = [];
    const bulk = digest || combined;
    const lifecycle = digest ? { captured:0, triaged:0, accepted:0, rejected:0, implemented:0, parked:0 } : null;
    const counts = summary || combined ? Object.fromEntries(RECORD_STATUSES.map(status => [status, 0])) : null;
    let { page, index, total, anchor, revision } = position;
    // Cursors keep the original 25-row unit across mixed revisions. Count
    // windows always start at rows 0, 100, 200, ... and return no records.
    if (cursor && !anchor) throw changed();
    if ((summary || bulk) && (index || (page - 1) % SCAN_PAGES)) throw invalid();
    // After a complete empty window the next boundary is aligned to
    // 100 rows. Read it once. Dense pages retain the smaller first read.
    const wide = summary || bulk || position.sparse;
    if (position.sparse && (summary || overview || combined || index || (page - 1) % SCAN_PAGES)) throw invalid();
    const sourceLimit = wide ? SUMMARY_SIZE : rowLimit;
    let pendingConfirmation = false;
    let nextRows = null;
    const result = next_cursor => ({
      ...(opening ? { first_size: rowLimit } : {}),
      ...(includeCounts && !countsUnavailable ? { counts_next_cursor: next_cursor } : {}),
      schema_version: 1, workflow_id: "proposal-register", selector, records,
      source_total: total, next_cursor: includeCounts ? nextRows : next_cursor, ...(countsUnavailable ? { counts_unavailable: true } : counts ? { counts } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      ...(pendingConfirmation ? { recheck_required: true } : {}),
    });
    for (let scanned = 0; scanned < SCAN_PAGES; scanned += wide ? SCAN_PAGES : 1) {
      const offset = wide ? 1 + (page - 1) / SCAN_PAGES : page;
      const source = await openProjectClient.listIdeas({ limit: sourceLimit, offset });
      if (!source || !Array.isArray(source.items) || source.items.length > sourceLimit || source.limit !== sourceLimit || source.offset !== offset ||
          !Number.isSafeInteger(source.total) || source.total < 0 || source.items.length !== Math.min(sourceLimit, Math.max(0, source.total - (offset - 1) * sourceLimit))) {
        throw new HttpError(502, "proposal_register_source_invalid", "Proposal list metadata could not be verified.");
      }
      if (total !== null && total !== source.total || (index > 0 && source.items[index - 1]?.ideaId !== anchor)) throw changed();
      total = source.total;
      // A status or linked Delivery edit can leave both the total and the
      // boundary unchanged. Only multi-window openings need a second check.
      if (includeCounts && total > SUMMARY_SIZE && openProjectClient.probeIntakeSources) {
        try {
          revision = binding(await openProjectClient.probeIntakeSources());
        } catch (error) {
          if (!(error?.statusCode >= 500)) throw error;
          countsUnavailable = true;
        }
      }
      const ids = source.items.map(row => row.ideaId);
      if (new Set(ids).size !== ids.length || ids.some(id => !/^idea-[1-9][0-9]*$/.test(id))) throw changed();
      // OpenProject sorts by descending ID. A stable total alone misses a
      // simultaneous insert and removal. For a gap, verify the previous
      // position rather than assuming Proposal IDs are contiguous.
      const number = id => BigInt(id.slice(5));
      if (ids.some((id, i) => i > 0 && number(id) >= number(ids[i - 1]))) throw changed();
      if (anchor && index === 0) {
        if (!ids.length || number(ids[0]) >= number(anchor)) throw changed();
        if (number(ids[0]) + 1n !== number(anchor)) {
          const boundary = (page - 1) * PAGE_SIZE;
          const prior = await openProjectClient.listIdeas({ limit: 1, offset: boundary });
          if (prior?.offset !== boundary || prior.limit !== 1 || prior.total !== total ||
              prior.items?.length !== 1 || prior.items[0].ideaId !== anchor) throw changed();
        }
      }
      // Apply the same source mapping as the final projection before touching
      // a related workspace or journal. Keep original offsets for paging.
      const inScope = row => selector.ingress === "all" || !ingressOf || ingressOf(row) === selector.ingress;
      // Implemented is already terminal for counts. Keep the current linked
      // outcome on actual rows so the Hub can still show the separate fact.
      const projectedLinks = new Map();
      const candidates = [];
      // Rows beyond the requested page only need evidence that can affect a count.
      const onlyTally = i => summary || (includeCounts && i >= rowLimit);
      for (let i = index; i < source.items.length; i++) {
        const row = source.items[i];
        if (overview || !row.deliveryRef || !inScope(row) || (onlyTally(i) && row.status === "implemented")) continue;
        if (selector.query) {
          // A name or note that misses every possible linked outcome needs
          // no Delivery read. Use the same projection for the final decision.
          const p = await projectRecord(row, { summary });
          projectedLinks.set(row, p);
          if (!matches(p, "done") && !matches(p, "done", "in-progress") &&
              !matches(p, "retired") && !matches(p, "waiting-on-source")) continue;
        }
        candidates.push(row);
      }
      const linkedIds = overview ? [] : [...new Set(candidates.flatMap(row => /^openproject:\/\/work_packages\/([1-9][0-9]*)$/.exec(row.deliveryRef ?? "")?.slice(1).map(Number) ?? []))];
      let delivery = null;
      if (linkedIds.length && typeof openProjectClient.listPrototypeDeliveryApplicationTargets === "function") {
        try {
          const targets = await openProjectClient.listPrototypeDeliveryApplicationTargets({ recordIds: linkedIds, statusOnly: true });
          const links = new Map();
          for (const target of targets) {
            // Missing, ambiguous or unknown status must not manufacture Done.
            links.set(target.recordRef, links.has(target.recordRef) || !DELIVERY_STATUSES.has(target.status) ? null : target.status);
          }
          delivery = links;
        } catch (error) {
          if ([401, 403].includes(error?.statusCode)) throw error;
        }
      }
      for (; index < source.items.length; index++) {
        const row = source.items[index];
        if (!inScope(row)) continue;
        let projected;
        try {
          projected = projectedLinks.get(row) ?? await projectRecord(row, { summary: onlyTally(index) });
        } catch (error) {
          // An unavailable off-page confirmation must not lose the verified page.
          // Authorization failures always invalidate the entire response.
          if (!includeCounts || index < rowLimit || !(error?.statusCode >= 500)) throw error;
          countsUnavailable = true;
          continue;
        }
        const observedAt = new Date().toISOString();
        const projection = overview ? { ...projected, body: null, decision_notes: null, triage_summary: null,
          source: { ...projected.source, context_ref: {}, native_ref: {} } } : projected;
        if (projection.repository_resolution_history_pending) pendingConfirmation = true;
        const linkedStatus = delivery?.get(projection.delivery_ref) ?? null;
        const deliveryLink = !overview && projection.delivery_ref ? { recordRef: projection.delivery_ref, status: linkedStatus,
          observedAt, sourceState: linkedStatus === null ? "unavailable" : "current" } : undefined;
        const status = stateOf(projection, deliveryLink);
        const matchesSelection = matches(projection, status, linkedStatus);
        const unverifiedLink = projection.projection_state === "current" && projection.status !== "implemented" &&
          deliveryLink?.sourceState === "unavailable";
        if (unverifiedLink) {
          const matchesDone = matches(projection, "done");
          const matchesRetired = matches(projection, "retired");
          const matchesActive = matches(projection, "done", "in-progress");
          const couldMatch = matchesDone || matchesActive || matchesRetired;
          if (combined && (matchesSelection || couldMatch)) {
            // A broad text match can still be displayed with its unavailable
            // link. Never guess the card totals or a status-dependent match.
            if (selector.status !== "all" || couldMatch && (!matchesSelection || !matchesDone || !matchesRetired || !matchesActive)) {
              throw new HttpError(502, "proposal_register_status_unavailable", "Delivery status could not be confirmed for this Proposal selection. Retry or choose All states.");
            }
            countsUnavailable = true;
          } else if (counts && (matchesSelection || couldMatch)) {
            throw new HttpError(502, "proposal_summary_source_unavailable", "Delivery status could not be confirmed for the Proposal counts.");
          }
          if (couldMatch && (!matchesSelection || matchesDone !== matchesRetired || matchesActive !== matchesDone)) {
            throw new HttpError(502, "proposal_register_status_unavailable", "Delivery status could not be confirmed for this Proposal selection. Retry or choose All states.");
          }
        }
        if (!matchesSelection) continue;
        if (counts) {
          counts[status]++;
          if (!combined || countsOnly || !selected(status) || includeCounts && index >= rowLimit) continue;
        }
        if (lifecycle) {
          if (!Object.hasOwn(lifecycle, projection.status) || projection.projection_state !== "current")
            throw new HttpError(502, "proposal_overview_invalid", "Proposal status could not be confirmed.");
          lifecycle[projection.status]++;
          const gate = projection.route?.source_custody;
          const request = gate?.classification === "new-repo-required" && (projection.status === "accepted" ||
            (projection.status === "implemented" && (projection.repository_resolution || gate.repository_gate_state === "resolved")));
          const action = !projection.delivery_ref && !["implemented", "rejected", "parked"].includes(projection.status);
          // Preserve the two examples used by the advisor and every row
          // that can contribute to an action, request or transition.
          if (!(page === 1 && index < 2) && !request && !action && projection.handoff.state !== "applied") continue;
        }
        records.push({ creationKnown:typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)), createdAt: row.createdAt ?? projection.updated_at, projection: overview ? projection : registerProjection(projection), ...(deliveryLink ? { deliveryLink } : {}), summaryOnly: true,
          history: { schema_version: 1, proposal_id: projection.proposal_id, record_version: projection.record_version, events: [], next_cursor: null } });
        if ((!bulk || includeCounts) && records.length === rowLimit) {
          const nextIndex = index + 1, more = (page - 1) * PAGE_SIZE + nextIndex < total;
          nextRows = more ? encodeCursor({ page: page + Math.floor(nextIndex / PAGE_SIZE), index: nextIndex % PAGE_SIZE, total, sparse: false,
            anchor: row.ideaId }, cursorScope) : null;
          if (!includeCounts) return result(nextRows);
        }
      }
      if (opening && !includeCounts) return result(null);
      page += wide ? SCAN_PAGES : 1; index = 0; anchor = ids.at(-1);
      if ((page - 1) * PAGE_SIZE >= total) {
        if (revision && (!openProjectClient.probeIntakeSources ||
            binding(await openProjectClient.probeIntakeSources()) !== revision)) throw changed();
        return result(null);
      }
    }
    const sparse = !bulk && !summary && !overview && !records.length && (page - 1) % SCAN_PAGES === 0;
    const continuation = includeCounts ? { ...cursorScope, view:"summary" } : cursorScope;
    return result(encodeCursor({ page, index: 0, total, anchor, sparse, revision }, continuation));
  };
}
