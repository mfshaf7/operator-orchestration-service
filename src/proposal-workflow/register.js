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
  if (cursor == null || cursor === "") return { page: 1, index: 0, total: null, anchor: null };
  if (typeof cursor !== "string" || cursor.length > 600 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  let value;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { throw invalid(); }
  if (!value || Object.keys(value).sort().join() !== "anchor,index,page,selector,total" || value.selector !== binding(selector) ||
      !Number.isSafeInteger(value.page) || value.page < 1 || value.page > 10000000 || !Number.isSafeInteger(value.index) || value.index < 0 || value.index >= PAGE_SIZE ||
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
function matches(p, status, selector) {
  const matchesStatus = selector.status === "all" ||
    (STATUS_GROUPS[selector.status]?.includes(status) ?? status === selector.status);
  if (!matchesStatus || selector.ingress !== "all" && p.source.ingress !== selector.ingress) return false;
  if (!selector.query) return true;
  return [p.proposal_id, p.record_ref, p.title, p.body, p.record_version, p.source.ingress, "Workspace Proposals", p.route?.target,
    p.route?.rationale, p.route?.source_custody.owner, p.route?.source_custody.source_ref, p.route?.source_custody.rationale,
    p.route?.source_custody.repository_mode, p.route?.source_custody.repository_gate_state, status,
    status === "ready-to-route" ? "review" : status === "waiting-on-repository"
      ? p.repository_resolution_history_pending ? "confirm repo waiting on repository" : "repo needed waiting on repository"
      : status === "waiting-on-source" ? "needs source" : ""]
    .filter(Boolean).join(" ").toLowerCase().includes(selector.query);
}

// Summary reads do not expand Delivery children or grant mutation authority.
// Only a persisted repository acknowledgement requires a journal check.
export function createProposalRegisterReader({ openProjectClient, projectRecord, ingressOf }) {
  return async function readRegister({ cursor = null, view = null, ...input } = {}) {
    const selector = selectorOf(input);
    const overview = view === "overview";
    const summary = view === "summary";
    if (view !== null && !overview && !summary || (overview || summary) && selector.status !== "all" ||
        overview && (selector.query || selector.ingress !== "all")) throw invalid();
    const cursorScope = view ? { ...selector, view } : selector;
    const position = cursorOf(cursor, cursorScope), records = [];
    const counts = summary ? Object.fromEntries(RECORD_STATUSES.map(status => [status, 0])) : null;
    let { page, index, total, anchor } = position;
    // Cursors keep the original 25-row unit across mixed revisions. Count
    // windows always start at rows 0, 100, 200, ... and return no records.
    if (summary && (index || anchor || (page - 1) % SCAN_PAGES)) throw invalid();
    const sourceLimit = summary ? SUMMARY_SIZE : PAGE_SIZE;
    const result = next_cursor => ({
      schema_version: 1, workflow_id: "proposal-register", selector, records,
      source_total: total, next_cursor, ...(counts ? { counts } : {}),
    });
    for (let scanned = 0; scanned < SCAN_PAGES; scanned += summary ? SCAN_PAGES : 1) {
      const offset = summary ? 1 + (page - 1) / SCAN_PAGES : page;
      const source = await openProjectClient.listIdeas({ limit: sourceLimit, offset });
      if (!source || !Array.isArray(source.items) || source.items.length > sourceLimit || source.limit !== sourceLimit || source.offset !== offset ||
          !Number.isSafeInteger(source.total) || source.total < 0 || source.items.length !== Math.min(sourceLimit, Math.max(0, source.total - (offset - 1) * sourceLimit))) {
        throw new HttpError(502, "proposal_register_source_invalid", "Proposal list metadata could not be verified.");
      }
      if (total !== null && total !== source.total || (index > 0 && source.items[index - 1]?.ideaId !== anchor)) throw changed();
      total = source.total;
      const ids = source.items.map(row => row.ideaId);
      if (new Set(ids).size !== ids.length || ids.some(id => !/^idea-[1-9][0-9]*$/.test(id))) throw changed();
      // Apply the same source mapping as the final projection before touching
      // a related workspace or journal. Keep original offsets for paging.
      const inScope = row => selector.ingress === "all" || !ingressOf || ingressOf(row) === selector.ingress;
      // Implemented is already terminal for counts. Keep the current linked
      // outcome on actual rows so the Hub can still show the separate fact.
      const candidates = source.items.slice(index).filter(row => inScope(row) && (!summary || row.status !== "implemented"));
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
        const projected = await projectRecord(row, { summary }), observedAt = new Date().toISOString();
        const projection = overview ? { ...projected, body: null, decision_notes: null, triage_summary: null,
          source: { ...projected.source, context_ref: {}, native_ref: {} } } : projected;
        const linkedStatus = delivery?.get(projection.delivery_ref) ?? null;
        const deliveryLink = !overview && projection.delivery_ref ? { recordRef: projection.delivery_ref, status: linkedStatus,
          observedAt, sourceState: linkedStatus === null ? "unavailable" : "current" } : undefined;
        const status = stateOf(projection, deliveryLink);
        const matchesSelection = matches(projection, status, selector);
        const unverifiedLink = projection.projection_state === "current" && projection.status !== "implemented" &&
          deliveryLink?.sourceState === "unavailable";
        if (unverifiedLink) {
          const matchesDone = matches(projection, "done", selector);
          const matchesRetired = matches(projection, "retired", selector);
          const couldMatch = matchesDone || matchesRetired;
          if (counts && (matchesSelection || couldMatch)) {
            throw new HttpError(502, "proposal_summary_source_unavailable", "Delivery status could not be confirmed for the Proposal counts.");
          }
          if (couldMatch && (!matchesSelection || matchesDone !== matchesRetired)) {
            throw new HttpError(502, "proposal_register_status_unavailable", "Delivery status could not be confirmed for this Proposal selection. Retry or choose All states.");
          }
        }
        if (!matchesSelection) continue;
        if (counts) {
          counts[status]++;
          continue;
        }
        records.push({ creationKnown:typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)), createdAt: row.createdAt ?? projection.updated_at, projection: overview ? projection : registerProjection(projection), ...(deliveryLink ? { deliveryLink } : {}), summaryOnly: true,
          history: { schema_version: 1, proposal_id: projection.proposal_id, record_version: projection.record_version, events: [], next_cursor: null } });
        if (records.length === PAGE_SIZE) {
          const nextIndex = index + 1, more = (page - 1) * PAGE_SIZE + nextIndex < total;
          return result(more ? encodeCursor({ page: nextIndex === PAGE_SIZE ? page + 1 : page, index: nextIndex % PAGE_SIZE, total,
            anchor: nextIndex === PAGE_SIZE ? null : row.ideaId }, cursorScope) : null);
        }
      }
      page += summary ? SCAN_PAGES : 1; index = 0; anchor = null;
      if ((page - 1) * PAGE_SIZE >= total) return result(null);
    }
    return result(encodeCursor({ page, index: 0, total, anchor: null }, cursorScope));
  };
}
