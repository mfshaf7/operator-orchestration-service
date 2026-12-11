import assert from "node:assert/strict";
import test from "node:test";
import { executionPIActiveRoots, executionPISelection, projectExecutionPIBoard, projectExecutionPISource } from "../src/delivery-execution-pi-source.js";

const pi = "PI-2026-04";
const target = "PI-2026-05";
const selection = executionPISelection(new URLSearchParams({ view: "execution-pi", pi, limit: "1" }));

function ownerResponse() {
  return {
    schema_version: 1, source: "openproject-delivery-pi", pi, epic_id: null, total: 2, next_after: 41, related_pis: [],
    packages: [{
      id: 41, title: "Deliver a personal website", status: "In Progress", family: null,
      items: [{
        id: 61, type: "User story", status: "Done", ancestor_ids: [41, 53],
        target_pi: target, iteration: "Iteration 2",
        move: {
          from_pi: pi, to_pi: target, status_before: "In Progress",
          record_ref: "openproject://work_packages/61/activities/126", observed_at: "2026-04-27T12:00:00.000000Z",
        },
      }],
    }],
  };
}

test("Execution PI accepts a native transition while preserving the source and resulting PI", () => {
  const projection = projectExecutionPISource(ownerResponse(), selection);
  assert.equal(projection.pi, pi);
  assert.equal(projection.mutation_authority, "none");
  assert.equal(projection.packages[0].source_ref, "openproject://work_packages/41");
  assert.deepEqual(projection.packages[0].items[0].move, ownerResponse().packages[0].items[0].move);
  assert.equal(projection.next_after, 41);
});

test("Execution PI rejects invalid pagination or more than one view selector", () => {
  for (const input of [
    "pi=PI-2026-04&limit=26", "pi=PI-2026-04&after=1&epic_id=41",
    "pi=PI-2026-04&pi=PI-2026-05", "pi=PI-2026-04&status=done",
  ]) {
    assert.throws(() => executionPISelection(new URLSearchParams(input)), { code: "delivery_execution_pi_invalid" });
  }
});

test("Execution PI rejects unrelated scope, history and ancestor evidence", () => {
  for (const mutate of [
    source => { source.pi = target; },
    source => { source.packages[0].items[0].move.record_ref = "openproject://work_packages/62/activities/126"; },
    source => { source.packages[0].items[0].ancestor_ids = [42, 53]; },
    source => { source.packages[0].items[0].move = null; },
    source => { source.next_after = 42; },
  ]) {
    const source = ownerResponse();
    mutate(source);
    assert.throws(() => projectExecutionPISource(source, selection), { code: "delivery_execution_pi_source_invalid" });
  }
});

test("Only the original Epic's exact read provides its scope across PIs", () => {
  const exact = executionPISelection(new URLSearchParams({ view: "execution-pi", pi, epic_id: "41" }));
  const related = [
    { pi, recorded_item_count: 2, assigned_item_count: 1 },
    { pi: target, recorded_item_count: 1, assigned_item_count: 1 },
  ];
  const source = { ...ownerResponse(), epic_id: 41, total: 1, next_after: null, related_pis: related };
  assert.deepEqual(projectExecutionPISource(source, exact).related_pis, related);
  assert.throws(() => projectExecutionPISource({ ...ownerResponse(), related_pis: related }, selection),
    { code: "delivery_execution_pi_source_invalid" });
  assert.throws(() => projectExecutionPISource({ ...source, related_pis: [related[1], related[0]] }, exact),
    { code: "delivery_execution_pi_source_invalid" });
});

test("The PI board keeps moved work distinct and preserves an outside-PI dependency", () => {
  const moved = projectExecutionPISource(ownerResponse(), selection);
  assert.deepEqual(executionPIActiveRoots(moved), []);
  const previous = projectExecutionPIBoard(moved, []).packages[0];
  assert.equal(previous.posture, "Deferred");
  assert.deepEqual(previous.progress, { completed: 0, retired: 0, open: 0, moved: 1, total: 1 });

  const currentSelection = executionPISelection(new URLSearchParams({ view: "execution-pi", pi: target, limit: "1" }));
  const current = ownerResponse();
  current.pi = target;
  Object.assign(current.packages[0].items[0], { status: "ready", move: null });
  const currentScope = projectExecutionPISource(current, currentSelection);
  assert.deepEqual(executionPIActiveRoots(currentScope), [41]);
  const epic = { id: 41, record_ref: "openproject://work_packages/41", status: "in-progress" };
  const tree = { ...epic, type: "Epic", children: [{ id: 53, type: "Feature", status: "ready", children: [
    { id: 61, type: "User story", status: "ready", ready_contract_satisfied: true, dependency_blocked: true },
    { id: 72, type: "User story", status: "in-progress", target_pi: "PI-2026-06" },
  ] }] };
  const card = projectExecutionPIBoard(currentScope, [{ epic, execution_tree: tree }]).packages[0];
  assert.equal(card.posture, "Blocked");
  assert.equal(card.progress.total, 1);
});
