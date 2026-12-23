import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { canonicalDigest } from "../delivery-art/canonical-json.js";
import { HttpError } from "../errors.js";
import { createPrivateFileTransactions } from "../persistence/private-file-transactions.js";

const conflict = () =>
  new HttpError(409, "intake_changed", "This handoff has changed. Reload Intake before deciding.");
const invalid = () => new HttpError(400, "intake_invalid", "Check the request, decision and reason.");
const unavailable = () =>
  new HttpError(503, "intake_unavailable", "Delivery requests are unavailable. Check Intake before retrying.");
const visible =
  "id,kind,source_id,source_version,title,summary,owner,status,sender,sent_at,reviewer,decided_at,reason,target_ref,receipt_ref";
const open = "status IN ('pending','applying')";
const clean = (value, limit) =>
  String(value ?? "")
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, "");
const sourcePattern = /^(proposal|prototype):[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function projection(record, actor) {
  const { payload, fingerprint, source, ...row } = record;
  return {
    ...row,
    can_withdraw: row.status === "pending" && row.sender === actor,
    can_resume: row.status === "applying" && row.reviewer === actor,
  };
}

// Durable commands live apart from the rebuildable historical Epic index.
// Each locked operation affects one source. No DB transaction spans a network call.
export function createIntakeReview({ root, routes, audit, clock = () => new Date() }) {
  let db, files, opening;
  async function ready() {
    if (db) return;
    if (!root) throw unavailable();
    opening ??= import("node:sqlite")
      .then(({ DatabaseSync }) => {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const file = join(root, "requests.sqlite");
        const dir = lstatSync(root);
        if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077) throw unavailable();
        try {
          closeSync(openSync(file, "wx", 0o600));
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
        const info = lstatSync(file);
        if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) throw unavailable();
        files = createPrivateFileTransactions({ root, failure: () => conflict() });
        const connection = new DatabaseSync(file);
        try {
          connection.exec(`
          PRAGMA busy_timeout=1000;
          PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS requests(
            id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
            source_version TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, owner TEXT,
            status TEXT NOT NULL CHECK(status IN ('pending','applying','accepted','declined','withdrawn')),
            sender TEXT NOT NULL, sent_at TEXT NOT NULL, reviewer TEXT, decided_at TEXT, reason TEXT,
            target_ref TEXT, receipt_ref TEXT, fingerprint TEXT NOT NULL, payload TEXT
          ) STRICT;
          CREATE UNIQUE INDEX IF NOT EXISTS one_open_request ON requests(source) WHERE ${open};
          CREATE INDEX IF NOT EXISTS by_source ON requests(source);
          CREATE INDEX IF NOT EXISTS by_state ON requests(status);
        `);
          db = connection;
        } catch (error) {
          connection.close();
          throw error;
        }
      })
      .catch(() => {
        throw unavailable();
      })
      .finally(() => {
        opening = null;
      });
    await opening;
  }
  const stamp = () => clock().toISOString();
  const byId = (id) => db.prepare("SELECT * FROM requests WHERE id=?").get(id);
  function emit(record, identity) {
    audit?.emit({
      event_type: "delivery.intake." + record.status,
      request_id: record.id,
      caller: { id: identity.callerId },
      operator: { id: identity.actor },
      correlation_id: identity.correlationId,
    });
  }
  async function submit(route, input, identity, previous = null) {
    await ready();
    const adapter = routes[route];
    const { sourceId, version, title, summary, owner } = await adapter.describe({
      ...input,
      correlationId: identity.correlationId,
    });
    const kind = route === "prototype" ? route : "proposal";
    const source = kind + ":" + sourceId;
    if (!sourcePattern.test(source) || typeof version !== "string" || !version.trim() || !title?.trim())
      throw invalid();
    const payload = { route, input };
    const digest = canonicalDigest(payload);
    if (previous !== null && (typeof previous !== "string" || !uuid.test(previous))) throw invalid();
    return files.withLock(source, () => {
      const last = db.prepare("SELECT * FROM requests WHERE source=? ORDER BY rowid DESC LIMIT 1").get(source);
      if (
        last &&
        last.fingerprint === digest &&
        last.sender === identity.actor &&
        (previous === null || previous === last.id || ["pending", "applying"].includes(last.status)) &&
        (["pending", "applying", "accepted"].includes(last.status) || previous !== last.id)
      ) {
        return projection(last, identity.actor);
      }
      if (last && (["pending", "applying", "accepted"].includes(last.status) || previous !== last.id))
        throw conflict();
      if (!last && previous) throw conflict();
      const id = randomUUID();
      db.prepare(
        `INSERT INTO requests (id,source,kind,source_id,source_version,title,summary,owner,status,sender,sent_at,fingerprint,payload)
        VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
      ).run(
        id,
        source,
        kind,
        sourceId,
        version,
        clean(title, 512),
        clean(summary, 4096),
        owner || null,
        identity.actor,
        stamp(),
        digest,
        JSON.stringify(payload),
      );
      const row = byId(id);
      emit(row, identity);
      return projection(row, identity.actor);
    });
  }
  async function list(query, identity) {
    const view = query.get("view") ?? "pending",
      source = query.get("source"),
      q = query.get("q") ?? "";
    if (view === "counts" && query.size === 1) {
      await ready();
      const counts = db
        .prepare("SELECT status,count(*) AS n FROM requests WHERE " + open + " GROUP BY status")
        .all();
      return { view, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
    }
    const limit = Number(query.get("limit") ?? 25),
      offset = Number(query.get("offset") ?? 0);
    if (
      [...query.keys()].some(
        (k) => !["view", "source", "q", "limit", "offset"].includes(k) || query.getAll(k).length !== 1,
      ) ||
      !["pending", "decided"].includes(view) ||
      (source !== null && (!sourcePattern.test(source) || query.size !== 1)) ||
      ![25, 50, 100].includes(limit) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % limit ||
      q.length > 128
    )
      throw invalid();
    await ready();
    const rows = source
      ? db.prepare("SELECT " + visible + " FROM requests WHERE source=? ORDER BY rowid DESC LIMIT 1").all(source)
      : null;
    if (rows) return { source, request: rows.length ? projection(rows[0], identity.actor) : null };
    const where =
      " FROM requests WHERE " +
      (view === "pending" ? open : "NOT (" + open + ")") +
      (q ? " AND instr(lower(title||' '||source_id||' '||kind||' '||ifnull(owner,'')),lower(?))>0" : "");
    const args = q ? [q] : [];
    db.exec("BEGIN");
    try {
      const counts = db.prepare("SELECT status,count(*) AS n FROM requests GROUP BY status").all();
      const total = db.prepare("SELECT count(*) AS n" + where).get(...args).n;
      const page = db
        .prepare(
          "SELECT " +
            visible +
            where +
            " ORDER BY rowid " +
            (view === "pending" ? "ASC" : "DESC") +
            " LIMIT ? OFFSET ?",
        )
        .all(...args, limit, offset)
        .map((row) => projection(row, identity.actor));
      return {
        view,
        q,
        limit,
        offset,
        total,
        rows: page,
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      };
    } finally {
      db.exec("COMMIT");
    }
  }
  async function decide(command, identity) {
    const { id, action, reason } = command ?? {};
    if (
      typeof id !== "string" ||
      !uuid.test(id) ||
      !["accept", "decline", "withdraw"].includes(action) ||
      Object.keys(command).some((k) => !["id", "action", "reason"].includes(k)) ||
      (action === "decline"
        ? typeof reason !== "string" || !reason.trim() || reason.length > 500
        : reason !== undefined)
    )
      throw invalid();
    await ready();
    const found = byId(id);
    if (!found) throw new HttpError(404, "intake_missing", "This handoff was not found.");
    return files.withLock(found.source, async () => {
      let row = byId(id);
      const status = { accept: "accepted", decline: "declined", withdraw: "withdrawn" }[action];
      if (action === "withdraw" && row.sender !== identity.actor) {
        throw new HttpError(403, "intake_sender_required", "Only the sender can withdraw this request.");
      }
      if (row.status === status && row.reviewer === identity.actor && row.reason === (reason?.trim() ?? null))
        return projection(row, identity.actor);
      if (
        row.status !== "pending" &&
        !(row.status === "applying" && action === "accept" && row.reviewer === identity.actor)
      )
        throw conflict();
      if (action !== "accept") {
        db.prepare(
          "UPDATE requests SET status=?,reviewer=?,decided_at=?,reason=?,payload=NULL WHERE id=? AND status='pending'",
        ).run(status, identity.actor, stamp(), reason?.trim() ?? null, id);
      } else {
        const payload = JSON.parse(row.payload);
        if (canonicalDigest(payload) !== row.fingerprint) throw unavailable();
        // Persist acceptance after all admission checks, just before the first
        // possible write. A lost response must never reopen Decline or Withdraw.
        const beforeApply = () => {
          if (row.status === "applying") return;
          const changed = db
            .prepare(
              "UPDATE requests SET status='applying',reviewer=?,decided_at=? WHERE id=? AND status='pending'",
            )
            .run(identity.actor, stamp(), id);
          if (changed.changes !== 1) throw conflict();
          row = byId(id);
          emit(row, identity);
        };
        const result = await routes[payload.route].apply(payload.input, beforeApply, identity, row);
        if (
          row.status !== "applying" ||
          !/^openproject:\/\/work_packages\/[1-9]\d*$/.test(result.target) ||
          !result.receipt
        )
          throw unavailable();
        db.prepare(
          "UPDATE requests SET status='accepted',target_ref=?,receipt_ref=?,payload=NULL WHERE id=? AND status='applying'",
        ).run(result.target, result.receipt, id);
      }
      const updated = byId(id);
      emit(updated, identity);
      return projection(updated, identity.actor);
    });
  }
  return {
    submit,
    list,
    decide,
    close: () => {
      db?.close();
      db = null;
    },
  };
}
