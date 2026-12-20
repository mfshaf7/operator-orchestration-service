// Derived, single-writer Proposal summaries. A failed build may never replace
// an authorized revision. No commands, proposal bodies or journal text here.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, openSync, closeSync, renameSync, rmSync, lstatSync } from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { HttpError } from "../errors.js";
import { sourceRevisionDigest as digest } from "../console-source-authority.js";

export const changed = () =>
  new HttpError(409, "proposal_overview_changed", "Proposals changed. Refresh the overview.");
const invalid = () =>
  new HttpError(502, "proposal_overview_invalid", "Proposal coverage could not be confirmed.");
const reconciliationPeriod = 3_600_000;
const columns = "id,rev,title,updated,status,action,request,target,receipt,packet,reference,custody";
const pageSize = 100;
const settings = "PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096; PRAGMA temp_store=FILE;";
const schema = `
  CREATE TABLE meta(body TEXT NOT NULL,checksum TEXT NOT NULL);
  CREATE TABLE checks(part INTEGER PRIMARY KEY,checksum TEXT NOT NULL);
  CREATE TABLE items(
    id INTEGER PRIMARY KEY,rev TEXT NOT NULL,title TEXT NOT NULL,updated TEXT NOT NULL,status TEXT NOT NULL,
    action TEXT,request TEXT,target TEXT,receipt TEXT,packet TEXT,reference TEXT,custody TEXT);
  CREATE INDEX attachment ON items(custody) WHERE custody IS NOT NULL;
  CREATE INDEX priority ON items(action,CAST(id AS TEXT)) WHERE action IS NOT NULL;
  CREATE INDEX reviews ON items(CAST(id AS TEXT)) WHERE action IN ('captured','triaged','ready-to-route');
  CREATE INDEX requests ON items(request,id DESC) WHERE request IS NOT NULL;
  CREATE INDEX timeline ON items(target,updated DESC,CAST(id AS TEXT)) WHERE target IS NOT NULL;
  CREATE INDEX receipts ON items(target,receipt) WHERE receipt IS NOT NULL;
  CREATE VIRTUAL TABLE search USING fts5(text,tokenize='trigram case_sensitive 1',detail=none);
`;

function compact(p) {
  const gate = p.route?.source_custody;
  const eligible =
    gate?.classification === "new-repo-required" &&
    (p.status === "accepted" ||
      (p.status === "implemented" && (p.repository_resolution || gate.repository_gate_state === "resolved")));
  const request = !eligible
    ? null
    : p.repository_resolution_history_pending
      ? "confirmation"
      : gate.repository_gate_state === "resolved" || p.repository_resolution
        ? "resolved"
        : "repository";
  const target = p.handoff.state === "applied" ? p.route?.target : null;
  const action =
    request && request !== "resolved"
      ? request
      : target ||
          p.delivery_ref ||
          ["parked", "implemented", "rejected"].includes(p.status) ||
          gate?.repository_gate_state === "pending" ||
          p.repository_resolution_history_pending
        ? null
        : p.status === "accepted"
          ? "ready-to-route"
          : p.status;
  if (
    p.projection_state !== "current" ||
    (p.handoff.state === "applied" && !["delivery", "prototype"].includes(target)) ||
    !Number.isFinite(Date.parse(p.updated_at)) ||
    !p.title.trim()
  )
    throw invalid();
  return [
    Number(p.proposal_id.slice(5)),
    p.record_version,
    p.title,
    p.updated_at,
    p.status,
    action,
    request,
    target,
    target ? p.handoff.target_receipt_ref : null,
    target ? p.handoff.packet_ref : null,
    target ? p.handoff.target_record_ref : null,
    request && p.repository_resolution ? digest(p.repository_resolution.custody_request_id) : null,
  ];
}

function checkPage(page, offset, total) {
  if (
    page?.total !== total ||
    page.offset !== offset ||
    page.limit !== pageSize ||
    !Array.isArray(page.items) ||
    page.items.length !== Math.min(pageSize, total - (offset - 1) * pageSize)
  )
    throw changed();
}

// Verify all rows when reopening a file. An edit only needs to refresh
// checksums for the affected ID ranges, even in a large backlog.
function fingerprint(db, body, parts) {
  const hash = createHash("sha256").update(body);
  if (parts) {
    const rows = db.prepare("SELECT " + columns + " FROM items WHERE id BETWEEN ? AND ? ORDER BY id");
    const save = db.prepare("INSERT OR REPLACE INTO checks VALUES(?,?)");
    for (const part of parts) {
      const sum = createHash("sha256");
      for (const row of rows.iterate(part * 512, part * 512 + 511)) sum.update(JSON.stringify(row));
      save.run(part, sum.digest("hex"));
    }
  } else {
    const sums = new Map();
    for (const row of db.prepare("SELECT " + columns + " FROM items ORDER BY id").iterate()) {
      const part = Math.floor(row.id / 512);
      if (!sums.has(part)) sums.set(part, createHash("sha256"));
      sums.get(part).update(JSON.stringify(row));
    }
    for (const { part, checksum } of db.prepare("SELECT * FROM checks").iterate()) {
      if (sums.get(part)?.digest("hex") !== checksum) throw invalid();
      sums.delete(part);
    }
    if (sums.size) throw invalid();
    // FTS integrity covers its internal tables. Also verify that the
    // searchable text agrees with the primary list after a restart.
    for (const row of db
      .prepare("SELECT id,title,text FROM items LEFT JOIN search ON search.rowid=items.id")
      .iterate())
      if (row.text !== row.title.toLowerCase() + "\nidea-" + row.id) throw invalid();
  }
  for (const row of db.prepare("SELECT * FROM checks ORDER BY part").iterate())
    hash.update(JSON.stringify(row));
  return hash.digest("hex");
}

export function createOverviewStore({ root, namespace, source, project, clock = Date.now }) {
  const key = digest(["proposal-summary-v2", namespace, "governance-operations-console"]).slice(7);
  const file = root && path.join(root, "summary.db");
  let slot,
    flight,
    epoch = 0,
    DatabaseSync,
    reauthorize = false;
  const touched = new Set();
  function invalidate(proposalId) {
    if (!/^idea-[1-9]\d*$/.test(proposalId)) return;
    epoch++;
    touched.add(Number(proposalId.slice(5)));
  }
  function discard() {
    epoch++;
    slot?.db.close();
    slot = undefined;
    reauthorize = true;
  }
  async function probe() {
    const stamp = (await source.probeIntakeSources({ proposalsOnly: true })).proposals;
    if (
      !Number.isSafeInteger(stamp?.total) ||
      stamp.total < 0 ||
      (stamp.total
        ? !Number.isSafeInteger(stamp.latest?.[0]) ||
          !Number.isSafeInteger(stamp.latest?.[1]) ||
          !Number.isFinite(Date.parse(stamp.latest?.[2]))
        : stamp.latest !== null)
    )
      throw invalid();
    return stamp;
  }
  function restore() {
    if (!file) return;
    let db;
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid()) return;
      db = new DatabaseSync(file);
      db.exec(settings);
      const { body, checksum } = db.prepare("SELECT * FROM meta").get();
      const saved = JSON.parse(body);
      if (
        saved.key !== key ||
        clock() < saved.built ||
        fingerprint(db, body) !== checksum ||
        db.prepare("PRAGMA quick_check").get().quick_check !== "ok"
      )
        throw invalid();
      db.exec("INSERT INTO search(search) VALUES('integrity-check')");
      slot = { db, ...saved };
    } catch {
      db?.close();
    }
  }
  async function sync(stamp, force, ticket) {
    const now = clock();
    if (!DatabaseSync) ({ DatabaseSync } = await import("node:sqlite"));
    if (ticket !== epoch) throw changed();
    if (!slot && !reauthorize) restore();
    const old = slot;
    const elapsed = old ? now - old.built : Infinity;
    let full =
      force ||
      reauthorize ||
      !old ||
      elapsed < 0 ||
      elapsed >= reconciliationPeriod ||
      stamp.total < old.stamp.total;
    const same = old && digest(old.stamp) === digest(stamp);
    const pending = [...new Set([...(old?.pending ?? []), ...touched])];
    if (!full && same && !pending.length) return old;
    const cutoff = Date.parse(old?.stamp.latest?.[2]);
    if (
      !full &&
      !same &&
      (!source.listIdeaChanges || !Number.isFinite(cutoff) || Date.parse(stamp.latest?.[2]) < cutoff)
    )
      full = true;
    const temporary = file && file + ".building";
    let db = old?.db;
    let transaction = false;
    try {
      if (full) {
        if (temporary) {
          mkdirSync(root, { recursive: true, mode: 0o700 });
          for (const suffix of ["", "-journal"]) rmSync(temporary + suffix, { force: true });
          closeSync(openSync(temporary, "wx", 0o600));
        }
        db = new DatabaseSync(temporary || ":memory:");
        db.exec(settings + schema);
      }
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
      const set = db.prepare("INSERT OR REPLACE INTO items(" + columns + ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      const index = db.prepare("INSERT OR REPLACE INTO search(rowid,text) VALUES(?,?)");
      const previous = db.prepare("SELECT rev,updated FROM items WHERE id=?");
      const confirmations = new Set(full ? [] : pending);
      const parts = new Set();
      let dirty = full || !same;
      async function save(row) {
        const p = await project(row);
        const values = compact(p),
          id = values[0];
        if (!Number.isSafeInteger(id) || id < 1 || row.ideaId !== p.proposal_id) throw invalid();
        if (p.repository_resolution_history_pending) confirmations.add(id);
        else confirmations.delete(id);
        parts.add(Math.floor(id / 512));
        set.run(...values);
        index.run(id, p.title.toLowerCase() + "\n" + p.proposal_id);
      }
      let prior = Infinity,
        lastDate = Infinity,
        seen = 0,
        stop = false;
      // Once the earlier latest proposal is reached, include its entire
      // timestamp boundary. An edit within the same second can sort later.
      if (full || !same)
        for (let offset = 1; !stop && seen < stamp.total; offset++) {
          if (ticket !== epoch) throw changed();
          const params = { limit: pageSize, offset };
          const page = full ? await source.listIdeas(params) : await source.listIdeaChanges(params);
          checkPage(page, offset, stamp.total);
          for (const row of page.items) {
            const id = Number(row.ideaId.slice(5)),
              updated = Date.parse(row.updatedAt);
            if (
              !Number.isSafeInteger(id) ||
              id <= 0 ||
              row.ideaId !== "idea-" + id ||
              !Number.isFinite(updated) ||
              (full ? id >= prior : updated > lastDate || (updated === lastDate && id >= prior))
            )
              throw changed();
            if (
              !full &&
              seen === 0 &&
              (stamp.latest[0] !== id ||
                stamp.latest[1] !== row.lockVersion ||
                updated !== Date.parse(stamp.latest[2]))
            )
              throw changed();
            if (!full && updated < cutoff) {
              stop = true;
              break;
            }
            prior = id;
            lastDate = updated;
            seen++;
            const cached = !full && previous.get(id);
            if (!cached || cached.rev !== "version-" + row.lockVersion || cached.updated !== row.updatedAt)
              await save(row);
          }
          await yieldTurn();
        }
      if (!full && pending.length) {
        for (let i = 0; i < pending.length; i += 50) {
          const ids = pending.slice(i, i + 50);
          const originals = await source.getIntakeIdeas(ids);
          if (ids.some((id) => !originals.has(id))) {
            db.exec("ROLLBACK");
            transaction = false;
            return sync(stamp, true, ticket);
          }
          for (const id of ids) {
            const row = originals.get(id);
            if (!row || row.ideaId !== "idea-" + id) throw changed();
            await save(row);
            if (touched.has(id) || !confirmations.has(id)) dirty = true;
          }
        }
      }
      if (digest(await probe()) !== digest(stamp) || ticket !== epoch) throw changed();
      if (stamp.total) {
        const latest = previous.get(stamp.latest[0]);
        if (
          !latest ||
          latest.rev !== "version-" + stamp.latest[1] ||
          Date.parse(latest.updated) !== Date.parse(stamp.latest[2])
        )
          throw changed();
      }
      if (db.prepare("SELECT count(*) n FROM items").get().n !== stamp.total) {
        if (full) throw changed();
        db.exec("ROLLBACK");
        transaction = false;
        return sync(stamp, true, ticket);
      }
      if (!dirty) {
        db.exec("ROLLBACK");
        transaction = false;
        return old;
      }
      const meta = {
        key,
        stamp,
        revision: randomUUID(),
        built: full ? now : old.built,
        pending: [...confirmations],
      };
      const body = JSON.stringify(meta);
      db.exec("DELETE FROM meta");
      db.prepare("INSERT INTO meta VALUES(?,?)").run(body, fingerprint(db, body, parts));
      db.exec("COMMIT");
      transaction = false;
      if (full && file) {
        db.close();
        renameSync(temporary, file);
        db = new DatabaseSync(file);
        db.exec(settings);
      }
      if (full) old?.db.close();
      reauthorize = false;
      touched.clear();
      slot = { ...meta, db };
      return slot;
    } catch (error) {
      if (transaction) {
        try {
          db.exec("ROLLBACK");
        } catch {}
      }
      if (full && db !== old?.db) {
        try {
          db?.close();
        } catch {}
      }
      if (temporary) rmSync(temporary, { force: true });
      throw error;
    }
  }
  async function read(force = false) {
    let stamp;
    try {
      stamp = await probe();
    } catch (error) {
      // A subsequent grant cannot revive the old access scope. A denied
      // probe also invalidates an overlapping build before it commits.
      if ([401, 403, 404].includes(error.statusCode)) {
        epoch++;
        reauthorize = true;
      }
      throw error;
    }
    const current = flight;
    if (current) {
      const result = await current;
      if (!force && digest(stamp) === digest(result.stamp)) return result;
      return read(force);
    }
    const ticket = epoch;
    flight = sync(stamp, force, ticket);
    try {
      return await flight;
    } catch (error) {
      if ([401, 403, 404].includes(error.statusCode)) reauthorize = true;
      if (error.code?.startsWith("ERR_SQLITE") && error.errcode !== 5 && error.errcode !== 6) {
        discard();
        throw invalid();
      }
      throw error;
    } finally {
      flight = undefined;
    }
  }
  return {
    read,
    invalidate,
    close: () => {
      slot?.db.close();
      slot = undefined;
    },
  };
}
