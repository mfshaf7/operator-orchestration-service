import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { HttpError } from "./errors.js";
import { writePrivateJson } from "./persistence/private-file-transactions.js";
import { decodePrototypeDeliveryTargetMarker } from "./delivery-ingress/prototype-adapter.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const changed = () => new HttpError(409, "intake_changed", "Intake changed. Refresh the first page.");
const unavailable = () => new HttpError(503, "intake_unavailable", "Intake could not be verified. Try again.");
const invalid = () => new HttpError(400, "intake_invalid", "Choose a valid Intake page and filters.");
const REVISION_CHECK_MS = 30_000;
const MAX_AGE = 300_000;
const PAGE = 50;

function selectionOf(query) {
  for (const key of query.keys()) {
    if (!["q","owner","origin","status","limit","cursor"].includes(key) || query.getAll(key).length !== 1) throw invalid();
  }
  const selection = { query: (query.get("q") ?? "").trim().toLowerCase(),
    origin: query.get("origin") ?? "all", owner: query.get("owner") ?? "all", status: query.get("status") ?? "all" };
  const size = query.get("limit") ?? "25";
  const cursor = query.get("cursor");
  if (!["all","proposal","prototype"].includes(selection.origin) || selection.query.length > 128 || !selection.owner || selection.owner.length > 256 ||
      !["all","consumed","unverified"].includes(selection.status) || !["25","50","100"].includes(size) ||
      (cursor !== null && !/^[1-9]\d{0,8}\.[a-f0-9]{64}$/.test(cursor))) throw invalid();
  return { selection, limit: Number(size), cursor };
}

function summary(target, kind, data) {
  const delivery_id = "delivery-" + target.recordId;
  if (data && (data.delivery_id !== delivery_id || data.target_ref !== target.recordRef ||
    data.source_kind !== kind || !data.source_id || !data.receipt_ref || !data.source_ref)) throw unavailable();
  return { delivery_id, title: target.title, source_kind: kind,
    source_id: data?.source_id ?? null, source_ref: data?.source_ref ?? null,
    receipt_ref: data?.receipt_ref ?? null, owner: data?.owner_repo || target.ownerRepo || null,
    status: data ? "consumed" : "unverified" };
}

// Keep status facets independent of the active tab. Index the common paths
// once per revision. Free text examines only the selected owner's summaries.
function indexRows(snapshot) {
  const ids = new Map(), owners = new Map(), texts = new Map();
  const sources = new Set();
  function bucket(owner, origin = "all") {
    if (!owners.has(owner)) owners.set(owner, new Map());
    const origins = owners.get(owner);
    if (!origins.has(origin)) origins.set(origin, { all: [], consumed: [], unverified: [] });
    return origins.get(origin);
  }
  bucket("all");
  for (const row of snapshot.rows) {
    if (ids.has(row.delivery_id) || (row.source_id && sources.has(row.source_id))) throw unavailable();
    ids.set(row.delivery_id, row);
    if (row.source_id) sources.add(row.source_id);
    texts.set(row, [row.title,row.source_id,row.source_ref,row.linked_proposal_ref,row.receipt_ref,row.delivery_id,row.owner,row.source_kind]
      .filter(Boolean).join("\n").toLowerCase());
    for (const name of new Set(["all", row.owner].filter(Boolean))) {
      for (const origin of ["all", row.source_kind]) {
        const group = bucket(name, origin);
        group.all.push(row);
        group[row.status].push(row);
      }
    }
  }
  const choices = [...owners.keys()].filter(name => name !== "all").sort();
  return { snapshot, ids, page({ selection, limit, cursor }) {
    const { query, owner, status, origin } = selection;
    const group = owners.get(owner)?.get(origin);
    const exactSource = /^openproject:\/\/work_packages\/[1-9]\d*$/.test(query) ||
      /^record:\/\/prototypes\/[a-z0-9][a-z0-9._-]*$/.test(query);
    const exact = /^(?:delivery-|epic\s+#?|#)([1-9]\d*)$/.exec(query);
    let selected = group?.[status] ?? [];
    let consumed = group?.consumed.length ?? 0, unverified = group?.unverified.length ?? 0;
    if (query) {
      const row = exact && ids.get("delivery-" + exact[1]);
      const matches = exact ? row && (origin === "all" || row.source_kind === origin) && (owner === "all" || row.owner === owner) ? [row] : []
        : (group?.all ?? []).filter(item => exactSource
          ? item.source_ref === query || item.linked_proposal_ref === query
          : texts.get(item).includes(query));
      consumed = matches.reduce((n, item) => n + Number(item.status === "consumed"), 0);
      unverified = matches.length - consumed;
      selected = status === "all" ? matches : matches.filter(item => item.status === status);
    }
    const token = start => start + "." + digest([snapshot.revision, selection, limit, start]);
    const offset = cursor ? Number(cursor.split(".")[0]) : 0;
    if (cursor && (cursor !== token(offset) || offset >= selected.length || offset % limit)) throw changed();
    return { schema_version: 1, workflow_id: "delivery-intake-register", scope: "history",
      selection, limit, offset, handoff_total: ids.size, owners: choices, counts: { consumed, unverified }, total: selected.length,
      rows: selected.slice(offset, offset + limit), next_cursor: offset + limit < selected.length ? token(offset + limit) : null,
      revision: snapshot.revision, projected_at: snapshot.at };
  } };
}

export function createIntakeRegister({ root, namespace, probe, prototype, proposals, verify, clock, onInvalidate }) {
  const readers = new Map();
  let epoch = 0;
  function discard(key) {
    try { rmSync(path.join(root, key + ".json"), { force: true }); }
    catch { /* Stamps and expiry still apply on restart. */ }
  }
  function invalidate(denied = false) {
    epoch++;
    onInvalidate?.(denied);
    // Invalidate only our own snapshots. A filesystem error must never change
    // an acknowledged handoff into an apparent write failure.
    if (root) for (const key of readers.keys()) discard(key);
    readers.clear();
  }
  async function rebuild(context, stamp, key, initial, slot) {
    // A Delivery change still requires enumeration (including removals).
    // For an unchanged Proposal project, retain only positively matched
    // summaries in memory. A rebuild must never extend their original expiry.
    const now = clock().getTime();
    const previousProofs = slot.proofs;
    const reuse = previousProofs && now >= previousProofs.checked && now - previousProofs.checked < MAX_AGE &&
      stamp.proposals && digest(stamp.proposals) === digest(slot.index.snapshot.stamp.proposals);
    const proofs = { checked:reuse ? previousProofs.checked : now, rows:new Map() };
    const rows = [];
    let previous = 0;
    for (let number = 1; ; number++) {
      if (epoch !== initial) throw changed();
      const page = await prototype.listTargetPage({ limit: PAGE, page: number, scope: "history", intakeIndex: true });
      if (page.scope !== "history" || page.page?.number !== number || page.page.total !== stamp.delivery.total ||
        page.page.has_more !== (number * PAGE < stamp.delivery.total) || !Array.isArray(page.targets) ||
        page.targets.length > PAGE || page.targets.length > stamp.delivery.total) throw unavailable();
      for (const target of page.targets) {
        if (!Number.isSafeInteger(target.recordId) || target.recordId <= previous || !target.title ||
            target.recordRef !== "openproject://work_packages/" + target.recordId) throw unavailable();
        previous = target.recordId;
      }
      // Resolve backlinks as one project- and type-scoped batch. Never retain
      // complete idea records past this owner page or send them to the register.
      const cached = new Map(), identities = new Map(), ids = [];
      for (const target of page.targets) {
        if (!/^idea-[1-9]\d*$/.test(target.originIdeaRef)) continue;
        if (Number.isSafeInteger(target.recordVersion) && target.recordVersion >= 0) {
          const key = digest([target.recordId,target.recordVersion,target.originIdeaRef,target.title,target.ownerRepo,target.description]);
          identities.set(target,key);
          const prior = reuse && previousProofs.rows.get(key);
          if (prior) { cached.set(target,prior); proofs.rows.set(key,prior); continue; }
        }
        ids.push(target.originIdeaRef);
      }
      const readProposal = ids.length ? await proposals?.intakePageReader?.(ids) : null;
      for (let start = 0; start < page.targets.length; start += 3) {
        if (epoch !== initial) throw changed();
        const batch = await Promise.all(page.targets.slice(start, start + 3).map(async target => {
          if (cached.has(target)) return cached.get(target);
          let marker;
          try { marker = decodePrototypeDeliveryTargetMarker(target.description); }
          catch (error) {
            if (error.code === "prototype_delivery_target_marker_invalid") return summary(target, "prototype", null);
            throw error;
          }
          if (!marker && !target.originIdeaRef) return null;
          const kind = marker ? "prototype" : "proposal";
          if (!marker && !/^idea-[1-9]\d*$/.test(target.originIdeaRef)) return summary(target, kind, null);
          try {
            const result = await verify(target, context.callerId, context.correlationId,
              marker ? null : { target, source_kind: kind }, readProposal);
            const row = summary(target, kind, result.data);
            if (result.linked_proposal_ref) row.linked_proposal_ref = result.linked_proposal_ref;
            if (!marker && identities.has(target) && (row.receipt_ref || row.linked_proposal_ref)) {
              proofs.rows.set(identities.get(target),row);
            }
            return row;
          } catch (error) {
            if (!marker && error.statusCode === 404) return summary(target, kind, null);
            throw error;
          }
        }));
        rows.push(...batch.filter(Boolean));
      }
      if (!page.page.has_more) break;
    }
    if (digest(await probe()) !== digest(stamp) || epoch !== initial) throw changed();
    slot.proofs = proofs;
    const at = new Date(proofs.checked).toISOString();
    return { key, stamp, at, revision: digest([key, stamp, rows]), rows };
  }

  function sameHeads(current, saved) {
    return ["delivery", "proposals"].every(name => {
      const previous = saved[name];
      const head = Array.isArray(previous.latest) ? { ...previous, latest: previous.latest.slice(0, 1) } : previous;
      return digest(head) === digest(current[name]);
    });
  }

  async function load(context, key, slot, initial) {
    const file = root && path.join(root, key + ".json");
    const now = clock().getTime();
    const elapsed = now - slot.verified;
    const age = now - Date.parse(slot.index?.snapshot.at);
    if (slot.index && age >= 0 && age < MAX_AGE && elapsed >= 0 && elapsed < REVISION_CHECK_MS) {
      const heads = await probe({ compact: true });
      if (epoch !== initial) throw changed();
      if (sameHeads(heads, slot.index.snapshot.stamp)) return slot.index;
    }
    const stamp = await probe();
    slot.verified = now;
    if (epoch !== initial) throw changed();
    const fresh = snapshot => {
      const age = clock().getTime() - Date.parse(snapshot.at);
      return snapshot.key === key && age >= 0 && age < MAX_AGE && digest(snapshot.stamp) === digest(stamp);
    };
    if (slot.index && fresh(slot.index.snapshot)) return slot.index;
    if (file && !slot.index) {
      try {
        const { snapshot, checksum } = JSON.parse(readFileSync(file, "utf8"));
        if (fresh(snapshot) && checksum === digest(snapshot)) return indexRows(snapshot);
      } catch { /* Absent, damaged or incompatible derived data is a cache miss. */ }
    }
    const snapshot = await rebuild(context, stamp, key, initial, slot);
    if (epoch !== initial) throw changed();
    const index = indexRows(snapshot);
    if (file) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writePrivateJson(file, { snapshot, checksum: digest(snapshot) });
    }
    return index;
  }

  const callerKey = callerId => digest(["intake-v2", namespace, callerId]);
  // A journal change may leave the work package's updatedAt untouched.
  // Let an exact observation correct a contradictory register immediately.
  function observeExact({ callerId, deliveryId }, source, missing = false, linkedProposalRef) {
    const index = readers.get(callerKey(callerId))?.index;
    if (!index) return;
    const row = index.ids.get(deliveryId);
    if ((missing && row) || row?.linked_proposal_ref !== linkedProposalRef || (row?.receipt_ref ?? null) !== (source?.receipt_ref ?? null) ||
        source && (row?.source_id !== source.source_id || row?.source_ref !== source.source_ref ||
          row?.title !== source.title || row?.owner !== source.owner_repo || row?.source_kind !== source.source_kind)) invalidate();
  }

  return { invalidate, observeExact, async read(context) {
    const options = selectionOf(context.query);
    if (!context.callerId || !probe || !prototype?.listTargetPage) throw unavailable();
    const key = callerKey(context.callerId);
    const initial = epoch;
    if (!readers.has(key)) readers.set(key, {});
    const slot = readers.get(key);
    slot.pending ??= load(context, key, slot, initial)
      .then(index => slot.index = index)
      .catch(error => {
        if (readers.get(key) === slot) {
          readers.delete(key);
          if (root) discard(key);
        }
        if ([401,403].includes(error.statusCode)) {
          invalidate(true);
          throw new HttpError(error.statusCode, "intake_denied", "Intake access denied.");
        }
        if (error instanceof HttpError && error.statusCode === 409) throw error;
        throw unavailable();
      }).finally(() => { slot.pending = null; });
    const index = await slot.pending;
    if (epoch !== initial) throw changed();
    return index.page(options);
  } };
}
