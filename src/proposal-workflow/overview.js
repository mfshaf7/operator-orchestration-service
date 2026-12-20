import { HttpError } from "../errors.js";
import { sourceRevisionDigest as digest } from "../console-source-authority.js";
import { createOverviewStore, changed } from "./overview-store.js";

const journalChanged = () =>
  new HttpError(409, "proposal_journal_changed", "Handoff history changed. Refresh the history.");
const bad = () =>
  new HttpError(400, "proposal_overview_query_invalid", "Select a valid Proposal overview page.");
const groups = {
  confirmation: ["confirmation"],
  repository: ["repository"],
  review: ["captured", "triaged", "ready-to-route"],
};
const statuses = ["captured", "triaged", "accepted", "implemented", "rejected", "parked"];
const kinds = Object.values(groups).flat();
const fields = {
  workspace: [],
  moves: ["revision", "query", "labels", "offset", "limit"],
  requests: ["status", "cursor"],
  handoffs: ["revision", "journal", "query", "offset", "target", "limit", "home"],
  attachments: ["revision", "ids"],
};

function parse(params) {
  const {
    view,
    query = "",
    offset = "0",
    limit = "100",
    labels = "",
    status = "attention",
    target,
    journal,
    home = "",
    revision,
    ids = "",
  } = params;
  if (
    !Object.hasOwn(fields, view) ||
    Object.keys(params).some((k) => k !== "view" && !fields[view].includes(k)) ||
    !/^(0|[1-9]\d{0,8})$/.test(offset) ||
    !/^([1-9]\d?|100)$/.test(limit) ||
    query.length > 512 ||
    query.includes("\0") ||
    home.length > 256 ||
    (labels && labels.split(",").some((v) => !kinds.includes(v))) ||
    !["attention", "all", "repository", "resolved", "confirmation"].includes(status) ||
    (view === "handoffs" &&
      (!["prototype", "delivery"].includes(target) || (journal && !/^sha256:[0-9a-f]{64}$/.test(journal)))) ||
    (view === "attachments" &&
      (!ids ||
        ids.split(",").length > 50 ||
        ids.split(",").some((id) => !/^repository-custody-request:[A-Za-z0-9._:-]{1,150}$/.test(id)))) ||
    (fields[view].includes("revision") && !/^[a-f0-9-]{36}$/.test(revision))
  )
    throw bad();
  return {
    ...params,
    query: query.toLowerCase(),
    labels: labels.split(",").filter(Boolean),
    status,
    limit: Number(limit),
    offset: Number(offset),
  };
}

function summary(slot) {
  if (slot.summary) return slot.summary;
  const lifecycle = Object.fromEntries(statuses.map((key) => [key, 0]));
  const counts = { review: 0, repository: 0, confirmation: 0 };
  const handoffs = { delivery: 0, prototype: 0 };
  for (const { status, action, target, n } of slot.db
    .prepare("SELECT status,action,target,count(*) n FROM items GROUP BY status,action,target")
    .iterate()) {
    if (!Object.hasOwn(lifecycle, status)) throw changed();
    lifecycle[status] += n;
    if (action) counts[groups.review.includes(action) ? "review" : action] += n;
    if (target) handoffs[target] += n;
  }
  const examples = slot.db
    .prepare("SELECT 'idea-'||id proposal_id,title FROM items ORDER BY id DESC LIMIT 2")
    .all();
  return (slot.summary = { counts, lifecycle, handoffs, examples, total: slot.stamp.total });
}

// Use the first trigram to narrow candidates. Always check the entire literal
// substring. Short searches remain exact, including punctuation and Unicode.
function matching(query, labels) {
  if (!query) return ["", []];
  const gram = Array.from(query).slice(0, 3);
  const term = gram.length === 3 ? "search MATCH ? AND " : "";
  return [
    " AND (action IN (SELECT value FROM json_each(?)) OR id IN (SELECT rowid FROM search WHERE " +
      term +
      "instr(text,?)>0))",
    [JSON.stringify(labels), ...(term ? ['"' + gram.join("").replaceAll('"', '""') + '"'] : []), query],
  ];
}
function moves(slot, { query, labels, offset, limit }) {
  const [extra, args] = matching(query, labels);
  const where = " FROM items WHERE action IS NOT NULL" + extra;
  let counts = summary(slot).counts;
  if (query) {
    counts = { review: 0, repository: 0, confirmation: 0 };
    for (const { action, n } of slot.db
      .prepare("SELECT action,count(*) n" + where + " GROUP BY action")
      .iterate(...args))
      counts[groups.review.includes(action) ? "review" : action] += n;
  }
  const result = [];
  for (const [group, actions] of Object.entries(groups)) {
    if (offset >= counts[group]) {
      offset -= counts[group];
      continue;
    }
    const rows = slot.db
      .prepare(
        "SELECT 'idea-'||id id,title,rev version,updated updatedAt,action status" +
          where +
          " AND action IN (" +
          actions.map((name) => "'" + name + "'").join(",") +
          ") ORDER BY CAST(id AS TEXT) LIMIT ? OFFSET ?",
      )
      .all(...args, limit - result.length, offset);
    if (rows.length !== Math.min(counts[group] - offset, limit - result.length)) throw changed();
    result.push(...rows);
    offset = 0;
    if (result.length === limit) break;
  }
  return { counts, rows: result };
}

function requests(slot, { status, cursor }) {
  const scope = digest([slot.revision, status]);
  let start = 0;
  if (cursor) {
    if (!/^[0-9]{1,10}\.sha256:[a-f0-9]{64}$/.test(cursor)) throw bad();
    const [position, tag] = cursor.split(".");
    start = Number(position);
    if (tag !== digest([scope, start])) throw changed();
  }
  const states =
    status === "all"
      ? ["confirmation", "repository", "resolved"]
      : status === "attention"
        ? ["confirmation", "repository"]
        : [status];
  const where = " FROM items WHERE request IS NOT NULL AND request IN (SELECT value FROM json_each(?))";
  const args = JSON.stringify(states);
  const total = slot.db.prepare("SELECT count(*) n" + where).get(args).n;
  const rows = slot.db
    .prepare("SELECT id,rev,request" + where + " ORDER BY id DESC LIMIT 25 OFFSET ?")
    .all(args, start);
  const next = start + rows.length;
  return { total, rows, next_cursor: next < total ? next + "." + digest([scope, next]) : null };
}

// Read only the same first five journal pages as the Lifecycle overview and
// only when Lifecycle opens. Never count a matching native receipt twice.
export async function journalReceipts(service, callerId, correlationId, version) {
  const receipts = { prototype: [], delivery: [] };
  if (!version) return receipts;
  if (version !== (await service?.listVersion?.(callerId))) throw journalChanged();
  let cursor = null;
  for (let i = 0; i < 5; i++) {
    const page = await service.list({ callerId, correlationId, cursor, limit: "100" });
    for (const { projection: p } of page.transitions) {
      const target =
        p.route_id === "proposal-to-delivery"
          ? "delivery"
          : p.route_id === "proposal-to-prototype"
            ? "prototype"
            : null;
      if (target && p.application.receipt_ref) receipts[target].push(p.application.receipt_ref);
    }
    if (!(cursor = page.next_cursor)) break;
  }
  if (version !== (await service.listVersion(callerId))) throw journalChanged();
  return receipts;
}

function handoffs(slot, { target, query, home = "", offset, limit }, receipts) {
  const where =
    " FROM items WHERE target=? AND (receipt IS NULL OR receipt NOT IN (SELECT value FROM json_each(?)))";
  const counts = { ...summary(slot).handoffs };
  for (const key of ["prototype", "delivery"])
    if (receipts[key].length)
      counts[key] = slot.db.prepare("SELECT count(*) n" + where).get(key, JSON.stringify(receipts[key])).n;
  const args = [target, JSON.stringify(receipts[target])];
  const text = query
    ? " AND (id IN (SELECT rowid FROM search WHERE instr(text,?)>0) OR instr(lower('native:'||target||':idea-'||id||':'||coalesce(packet,receipt,'source-report')),?)>0 OR instr(lower(coalesce(reference,?)),?)>0)"
    : "";
  if (query) args.push(query, query, home, query);
  const total = query ? slot.db.prepare("SELECT count(*) n" + where + text).get(...args).n : counts[target];
  return {
    counts,
    total,
    rows: slot.db
      .prepare(
        "SELECT 'idea-'||id id,rev version,title,updated updatedAt,target,packet,receipt,reference" +
          where +
          text +
          " ORDER BY updated DESC,CAST(id AS TEXT) LIMIT ? OFFSET ?",
      )
      .all(...args, limit, offset),
  };
}

export function createProposalOverview(options) {
  const store = createOverviewStore(options);
  async function read(params, loadReceipts) {
    const input = parse(params);
    const { view, revision } = input;
    const receipts =
      view === "handoffs" && input.journal
        ? await loadReceipts(input.journal)
        : { delivery: [], prototype: [] };
    const slot = await store.read();
    if (revision && revision !== slot.revision) throw changed();
    const head = { schema_version: 1, view, revision: slot.revision };
    if (view === "workspace") return { ...head, ...summary(slot) };
    if (view === "moves") return { ...head, ...moves(slot, input) };
    if (view === "handoffs") return { ...head, ...handoffs(slot, input, receipts) };
    if (view === "attachments") {
      const keys = input.ids.split(",").map((id) => digest(id));
      return {
        ...head,
        rows: slot.db
          .prepare(
            "SELECT 'idea-'||id id,custody FROM items WHERE custody IN (SELECT value FROM json_each(?))",
          )
          .all(JSON.stringify(keys))
          .map((row) => ({ id: row.id, index: keys.indexOf(row.custody) })),
      };
    }
    const { rows, total, next_cursor } = requests(slot, input);
    const records = rows.length ? await options.source.getIntakeIdeas(rows.map((r) => r.id)) : new Map();
    const selected = [];
    for (const { id, rev, request } of rows) {
      const record = records.get(id);
      if (!record || record.ideaId !== "idea-" + id) throw changed();
      const p = await options.project(record);
      if (
        p.record_version !== rev ||
        (p.repository_resolution_history_pending
          ? "confirmation"
          : p.repository_resolution || p.route?.source_custody.repository_gate_state === "resolved"
            ? "resolved"
            : "repository") !== request
      )
        throw changed();
      selected.push({
        proposalId: p.proposal_id,
        title: p.title,
        recordRef: p.record_ref,
        recordVersion: rev,
        sourceCurrent: true,
        resolution: p.repository_resolution ?? null,
        gateState: p.route.source_custody.repository_gate_state,
        resolvedRepositoryRef: request === "repository" ? null : p.route.source_custody.source_ref,
        recovery: p.repository_resolution_history_pending ? p.repository_resolution : null,
      });
    }
    return { ...head, rows: selected, total, next_cursor };
  }
  return { read, invalidate: store.invalidate, close: store.close };
}
