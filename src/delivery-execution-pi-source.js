import { HttpError } from "./errors.js";
import { deliveryExecutionNavigation } from "./delivery-execution-navigation.js";

const piKey = /^PI-\d{4}-\d{2}$/u;
const workTypes = new Set(["Feature", "User story", "Defect", "Task", "Risk", "Milestone"]);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const nativeLabel = value => typeof value === "string" && value.trim().length > 0 && value.length <= 255;
const optionalLabel = value => value === null || nativeLabel(value);

export function executionPISelection(query) {
  const pi = query.get("pi");
  const rawAfter = query.get("after") ?? "0";
  const rawLimit = query.get("limit") ?? "25";
  const rawEpic = query.get("epic_id");
  const reviewPI = query.get("review_pi");
  const after = Number(rawAfter);
  const limit = Number(rawLimit);
  const epicId = rawEpic === null ? null : Number(rawEpic);
  if (
    [...query.keys()].some(key => !["view", "pi", "after", "limit", "epic_id", "review_pi"].includes(key) || query.getAll(key).length !== 1) ||
    (pi !== "unscheduled" && !piKey.test(pi ?? "")) || !/^(0|[1-9]\d*)$/u.test(rawAfter) ||
    !Number.isSafeInteger(after) || !/^[1-9]\d*$/u.test(rawLimit) || limit > 25 ||
    (rawEpic !== null && (!/^[1-9]\d*$/u.test(rawEpic) || !positiveId(epicId) || after !== 0)) ||
    (reviewPI !== null && (!piKey.test(reviewPI) || reviewPI === pi || after !== 0 || epicId !== null))
  ) {
    throw new HttpError(400, "delivery_execution_pi_invalid", "Select a valid Execution PI or package.");
  }
  return { pi, after, limit, epicId, reviewPI };
}

function invalidProjection() {
  return new HttpError(502, "delivery_execution_pi_source_invalid", "The owner returned incomplete or inconsistent PI records.");
}

function projectMove(move, id, pi) {
  if (move === null) return null;
  if (
    !move || move.from_pi !== pi || move.to_pi === pi || !optionalLabel(move.to_pi) ||
    typeof move.record_ref !== "string" ||
    !new RegExp(`^openproject://work_packages/${id}/activities/[1-9]\\d*$`, "u").test(move.record_ref) ||
    typeof move.observed_at !== "string" || !Number.isFinite(Date.parse(move.observed_at)) ||
    !nativeLabel(move.status_before)
  ) throw invalidProjection();
  return {
    from_pi: pi, to_pi: move.to_pi, status_before: move.status_before,
    record_ref: move.record_ref, observed_at: move.observed_at,
  };
}

export function projectExecutionPISource(source, { pi, after, limit, epicId, reviewPI = null }) {
  if (
    source?.schema_version !== 1 || source.source !== "openproject-delivery-pi" ||
    source.pi !== pi || source.epic_id !== epicId || !Array.isArray(source.packages) ||
    source.packages.length > limit || !Number.isSafeInteger(source.total) || source.total < source.packages.length
  ) throw invalidProjection();
  let lastId = after;
  const seenItems = new Set();
  const packages = source.packages.map(row => {
    if (
      !positiveId(row?.id) || row.id <= lastId || (epicId !== null && row.id !== epicId) ||
      !nativeLabel(row.title) || !nativeLabel(row.status) || !optionalLabel(row.family) || !Array.isArray(row.items) || row.items.length === 0
    ) throw invalidProjection();
    lastId = row.id;
    const items = row.items.map(item => {
      if (
        !positiveId(item?.id) || seenItems.has(item.id) || !workTypes.has(item.type) || !nativeLabel(item.status) ||
        !optionalLabel(item.target_pi) || !optionalLabel(item.iteration) ||
        !Array.isArray(item.ancestor_ids) || item.ancestor_ids[0] !== row.id ||
        !item.ancestor_ids.every(id => positiveId(id) && id !== item.id) ||
        new Set(item.ancestor_ids).size !== item.ancestor_ids.length
      ) throw invalidProjection();
      const move = projectMove(item.move, item.id, pi);
      if ((pi === "unscheduled" ? item.target_pi !== null || move !== null
        : item.target_pi === pi ? move !== null : move === null)) throw invalidProjection();
      seenItems.add(item.id);
      return {
        id: item.id, type: item.type, status: item.status, ancestor_ids: item.ancestor_ids,
        target_pi: item.target_pi, iteration: item.iteration, move,
      };
    });
    return { id: row.id, source_ref: `openproject://work_packages/${row.id}`, title: row.title, status: row.status, family: row.family, items };
  });
  if (source.next_after !== null && (
    epicId !== null || source.next_after !== lastId || packages.length !== limit
  )) throw invalidProjection();
  if (!Array.isArray(source.related_pis) || ((epicId === null || packages.length === 0) && source.related_pis.length)) {
    throw invalidProjection();
  }
  let lastPI = "";
  const relatedPIs = source.related_pis.map(entry => {
    if (!piKey.test(entry?.pi ?? "") || entry.pi <= lastPI || !positiveId(entry.recorded_item_count) ||
        !Number.isSafeInteger(entry.assigned_item_count) || entry.assigned_item_count < 0 ||
        entry.assigned_item_count > entry.recorded_item_count) throw invalidProjection();
    lastPI = entry.pi;
    return { pi: entry.pi, recorded_item_count: entry.recorded_item_count, assigned_item_count: entry.assigned_item_count };
  });
  const previous = source.previous_review ?? null;
  if (reviewPI === null ? previous !== null : previous?.pi !== reviewPI ||
    !Number.isSafeInteger(previous.open_items) || previous.open_items < 0) throw invalidProjection();
  return {
    schema_version: 1, workflow_id: "delivery-execution-pi", pi, epic_id: epicId, after,
    packages, total: source.total, next_after: source.next_after, related_pis: relatedPIs,
    previous_review: previous === null ? null : { pi: reviewPI, open_items: previous.open_items }, mutation_authority: "none",
  };
}

const terminal = new Set(["done", "retired"]);
const state = status => status.trim().toLowerCase().replaceAll(" ", "-");

export function executionPIActiveRoots(page) {
  return page.packages.filter(row => !terminal.has(state(row.status)) &&
    row.items.some(item => !item.move && !terminal.has(state(item.status)))).map(row => row.id);
}

export function projectExecutionPIBoard(page, initiatives) {
  const originals = new Map(initiatives.map(initiative => [initiative.epic?.id, initiative]));
  const packages = page.packages.map(row => {
    const ancestorIds = new Set(row.items.flatMap(item => item.ancestor_ids));
    const work = row.items.filter(item => !ancestorIds.has(item.id));
    const moved = work.filter(item => item.move);
    const assigned = work.filter(item => !item.move);
    const completed = assigned.filter(item => state(item.status) === "done").length;
    const retired = assigned.filter(item => state(item.status) === "retired").length;
    const open = assigned.filter(item => !terminal.has(state(item.status)));
    const rootStatus = state(row.status);
    let posture;
    if (!open.length || terminal.has(rootStatus)) {
      posture = moved.length ? "Deferred" : completed || rootStatus === "done" ? "Done" : "Retired";
    } else {
      const original = originals.get(row.id);
      const root = original?.execution_tree;
      if (!root || root.id !== row.id || root.record_ref !== row.source_ref) throw invalidProjection();
      const verified = deliveryExecutionNavigation(root);
      const held = new Set([...verified.blocked_work_item_ids, ...verified.held_work_item_ids]);
      const deferred = new Set(verified.deferred_work_item_ids);
      const ready = new Set(verified.prepared_work_item_ids);
      const active = new Set(verified.active_work_item_ids);
      const nodes = new Set();
      function visit(node) {
        nodes.add(node.id);
        for (const child of node.children ?? []) visit(child);
      }
      visit(root);
      if (open.some(item => !nodes.has(item.id))) throw invalidProjection();
      posture = verified.package_posture === "Deferred" || open.every(item => state(item.status) === "parked" || deferred.has(item.id))
        ? "Deferred"
        : open.every(item => held.has(item.id) || verified.blocking_scope === "package")
          ? "Blocked"
          : completed || open.some(item => active.has(item.id)) ? "In Progress"
            : open.some(item => ready.has(item.id)) ? "Ready" : "New";
    }
    return { ...row, posture, progress: { completed, retired, open: open.length, moved: moved.length, total: work.length } };
  });
  return { ...page, packages };
}
