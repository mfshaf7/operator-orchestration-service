import assert from "node:assert/strict";
import test from "node:test";

import {
  createDeliveryChangeService,
  DeliveryChangeServiceError,
} from "../src/delivery-change/service.js";

const timestamp = "2026-08-29T00:00:00.000Z";
const revisions = [
  `delivery-package:sha256:${"a".repeat(64)}`,
  `delivery-package:sha256:${"b".repeat(64)}`,
];
const digest = `sha256:${"c".repeat(64)}`;

function catalogRequest() {
  return {
    schema_version: 1,
    request_id: "catalog-mutation-1028",
    correlation_id: "delivery-change-command:1028-1",
    idempotency_key: "owner-repo-oos-v1",
    source_revision: "catalog-version-1",
    catalog_item_id: "owner-repo",
    mode: "add",
    target_value_id: null,
    operator: { id: "operator:workspace-owner" },
    acceptance: {
      decision: "apply",
      accepted_at: timestamp,
      accepted_by: "operator:workspace-owner",
      note: "Link the admitted repository.",
    },
    draft: {
      value_key: "operator-orchestration-service",
      label: "Operator Orchestration Service",
      description: "Shared operator workflow broker.",
      parent_catalog_value_key: null,
      planning_window_start_date: null,
      planning_window_end_date: null,
      repository_binding: {
        repo_name: "operator-orchestration-service",
        repo_ref: "repo://operator-orchestration-service",
        catalog_value_key: "operator-orchestration-service",
        receipt: {
          receipt_id: "repository-readiness-receipt:1234567890abcdef12345678",
          uri: `wgcf://receipts/repository-readiness/repository-readiness-receipt-1234567890abcdef12345678-${"c".repeat(64)}.json`,
          digest,
          issuer: "workspace-governance-control-fabric",
          target_scope: "repo:operator-orchestration-service",
          outcome: "ready",
          evaluated_at: timestamp,
          generation: 1,
        },
      },
    },
  };
}

function command(overrides = {}) {
  return {
    schema_version: 1,
    command_id: "delivery-change-command:1028-1",
    delivery_id: "delivery-886",
    expected_source_revision: revisions[0],
    operator: { id: "operator:workspace-owner" },
    acceptance: {
      decision: "apply",
      accepted_at: timestamp,
      accepted_by: "operator:workspace-owner",
      note: "Apply the reviewed change.",
    },
    operation: {
      type: "revise_work_item",
      payload: {
        work_item_id: "work-item-1028",
        changes: { subject: "Authoritative Delivery change contract" },
      },
    },
    ...overrides,
  };
}

function source(revision) {
  return {
    deliveryRecordId: 886,
    deliveryRecordRef: "openproject://work_packages/886",
    sourceRevision: revision,
    executionTree: {
      id: 886,
      record_ref: "openproject://work_packages/886",
      status: "in progress",
      subject: "Governed Console Execution",
      type: "Epic",
      children: [{
        id: 1028,
        record_ref: "openproject://work_packages/1028",
        status: "in progress",
        subject: "Authoritative Delivery change contract",
        type: "User story",
        owner_repo: revision === revisions[1] ? "operator-orchestration-service" : null,
        children: [],
      }],
    },
    dependencyRelations: [],
  };
}

function harness({
  catalogFailure = false,
  deliveryFailure = false,
  deliveryReadbackMismatch = false,
  lostWriteAcknowledgement = false,
  terminalEventFailure = false,
} = {}) {
  const calls = [];
  const activities = [];
  let sourceIndex = 0;
  const service = createDeliveryChangeService({
    audit: { emit(event) { calls.push({ operation: "audit", event }); } },
    catalogService: {
      async mutate(input) {
        calls.push({ operation: "catalog", input });
        if (catalogFailure) throw new Error("catalog failed");
        return {
          correlation_id: input.request.correlation_id,
          mutation_id: "catalog-mutation-1",
          status: "applied",
          receipt: {
            ref: "openproject://delivery-catalog/receipts/catalog-mutation-1",
            digest,
          },
        };
      },
    },
    clock: () => new Date(timestamp),
    deliveryService: {
      async createDeliveryWorkItem(input) {
        calls.push({ operation: "add", input });
        sourceIndex = 1;
        return { work_item_id: "work-item-1100", creation_applied: true };
      },
      async manageDeliveryBlocker(input) {
        calls.push({ operation: "blocker", input });
        sourceIndex = 1;
        return { work_item_id: input.workItemId, action_applied: input.action };
      },
      async manageDeliveryDependency(input) {
        calls.push({ operation: "dependency", input });
        sourceIndex = 1;
        return { target_work_item_id: input.targetWorkItemId, action_applied: input.action };
      },
      async manageDeliveryParking(input) {
        calls.push({ operation: "parking", input });
        sourceIndex = 1;
        return { work_item_id: input.workItemId, action_applied: input.action };
      },
      async moveDeliveryWorkItem(input) {
        calls.push({ operation: "move", input });
        sourceIndex = 1;
        return { work_item_id: input.workItemId, parent_work_item_id: input.newParentWorkItemId };
      },
      async updateDeliveryWorkItem(input) {
        calls.push({ operation: "revise", input });
        if (deliveryFailure) throw new Error("delivery failed");
        sourceIndex = 1;
        if (lostWriteAcknowledgement) throw new Error("Write acknowledgement unavailable");
        return { work_item_id: input.workItemId, changes_applied: { subject: true } };
      },
      async updateDeliveryInitiative(input) {
        calls.push({operation:"revise-initiative",input});sourceIndex=1;
        return {delivery_id:input.recordId,changes_applied:{description:true}};
      },
    },
    openProjectClient: {
      async addDeliveryChangeEvent({ raw }) {
        if (terminalEventFailure && activities.length === 1) {
          throw new Error("terminal event unavailable");
        }
        activities.push({ comment: raw, userRef: "/api/v3/users/1" });
      },
      async getDeliveryChangeAutomationUserRef() {
        return "/api/v3/users/1";
      },
      async getDeliveryChangeSource() {
        const projected = source(revisions[sourceIndex]);
        if (deliveryReadbackMismatch && sourceIndex === 1) {
          projected.executionTree.children[0].owner_repo = "another-owner";
        }
        return projected;
      },
      async listDeliveryChangeActivities() {
        return {
          items: activities,
          pageSize: 100,
          total: activities.length,
        };
      },
    },
  });
  return { activities, calls, service };
}

test("Delivery change applies once and replays its durable event", async () => {
  const target = harness();
  const first = await target.service.applyCommand({
    callerId: "governance-operations-console",
    command: command(),
    deliveryId: "delivery-886",
  });
  const replay = await target.service.applyCommand({
    callerId: "governance-operations-console",
    command: command(),
    deliveryId: "delivery-886",
  });
  const lookup = { deliveryId: "delivery-886", operatorId: "operator:workspace-owner", commandId: first.command_id };
  const observed = await target.service.readCommand(lookup);
  assert.equal(observed.state, "completed");
  assert.deepEqual(observed.result.receipt, first.receipt);
  assert.equal((await target.service.readCommand({ ...lookup, operatorId: "operator:other" })).state, "unconfirmed");
  assert.equal((await target.service.readCommand({ ...lookup, deliveryId: "delivery-887" })).state, "unconfirmed");
  assert.equal(first.status, "applied");
  assert.equal(first.after.source_revision, revisions[1]);
  assert.equal(replay.replayed, true);
  assert.equal(target.calls.filter((call) => call.operation === "revise").length, 1);
  assert.equal(target.activities.length, 2);
});

test("repository corrections bind the exact work item and require its unstarted guard", async () => {
  const target = harness();
  const result = await target.service.applyCommand({
    callerId: "governance-operations-console",
    command: command({
      operation: {
        type: "revise_work_item",
        payload: {
          work_item_id: "work-item-1028",
          changes: { owner_repo: "operator-orchestration-service" },
        },
      },
    }),
    deliveryId: "delivery-886",
  });
  assert.equal(result.status, "applied");
  const { input } = target.calls.find(call => call.operation === "revise");
  assert.equal(input.workItemId, "work-item-1028");
  assert.equal(input.ownerRepo, "operator-orchestration-service");
  assert.equal(input.requireUnstartedRepositoryCorrection, true);
});

test("Unconfirmed Execution writes with a changed source require work structure inspection", async () => {
  const target = harness({ lostWriteAcknowledgement: true });
  const input = { callerId: "governance-operations-console", deliveryId: "delivery-886", command: command() };
  const first = await target.service.applyCommand(input);
  const replay = await target.service.applyCommand(input);
  assert.equal(first.status, "partial_failure");
  assert.equal(first.next_action.code, "inspect_delivery_package");
  assert.equal(first.after.source_revision, revisions[1]);
  assert.equal(replay.status, "partial_failure");
  assert.equal(replay.replayed, true);
  assert.equal(target.calls.filter(call => call.operation === "revise").length, 1);
});

test("Delivery change rejects a stale package before mutation", async () => {
  const target = harness();
  await assert.rejects(
    target.service.applyCommand({
      callerId: "governance-operations-console",
      command: command({ expected_source_revision: revisions[1] }),
      deliveryId: "delivery-886",
    }),
    (error) => error instanceof DeliveryChangeServiceError &&
      error.code === "delivery_change_source_revision_stale",
  );
  assert.equal(target.calls.some((call) => call.operation === "revise"), false);
});

test("root revision uses the native initiative writer once and preserves unsupported-field denial", async () => {
  const target=harness();
  const input={callerId:"governance-operations-console",deliveryId:"delivery-886",command:command({operation:{type:"revise_work_item",payload:{work_item_id:"work-item-886",changes:{subject:"Updated initiative",description:"Reviewed complete narrative"}}}})};
  const result=await target.service.applyCommand(input),replay=await target.service.applyCommand(input);
  assert.equal(result.status,"applied");assert.equal(replay.replayed,true);
  assert.equal(target.calls.filter(c=>c.operation==="revise-initiative").length,1);
  assert.equal(target.calls.some(c=>c.operation==="revise"),false);
  assert.equal(target.calls.find(c=>c.operation==="revise-initiative").input.description,"Reviewed complete narrative");
  const denied=harness();const rejected=await denied.service.applyCommand({...input,command:command({operation:{type:"revise_work_item",payload:{work_item_id:"work-item-886",changes:{iteration:"PI-2026-04 / Iteration 1"}}}})});
  assert.equal(rejected.status,"rejected");assert.equal(rejected.before.source_revision,rejected.after.source_revision);
  assert.equal(denied.calls.some(c=>c.operation==="revise-initiative"||c.operation==="revise"),false);
});

test("Reviewed note-only revisions and additions reach the native work-note path", async () => {
  const examples = [
    { type: "revise_work_item", payload: { work_item_id: "work-item-1028", changes: {}, work_note: "Confirm the release window." } },
    { type: "revise_work_item", payload: { work_item_id: "work-item-886", changes: {}, work_note: "Capture the Epic decision." } },
    { type: "add_work_item", payload: { parent_work_item_id: "work-item-1028", type: "Task", subject: "Prepare rollout", work_note: "Keep the release checklist handy." } },
  ];
  for (const [index, operation] of examples.entries()) {
    const target = harness();
    const result = await target.service.applyCommand({
      callerId: "governance-operations-console", deliveryId: "delivery-886", command: command({ operation }),
    });
    assert.equal(result.status, "applied");
    const write = target.calls.find(call => call.operation === ["revise", "revise-initiative", "add"][index]);
    assert.equal(write.input.workNote, operation.payload.work_note);
    assert.equal(write.input.subject, operation.payload.subject);
  }
});

test("Repository request routes to Repository without mutating Delivery", async () => {
  const target = harness();
  const result = await target.service.applyCommand({
    callerId: "governance-operations-console",
    deliveryId: "delivery-886",
    command: command({
      operation: {
        type: "request_repository",
        payload: {
          work_item_id: "work-item-1028",
          reason: "The active work now needs independent source custody.",
        },
      },
    }),
  });
  assert.equal(result.status, "routed");
  assert.equal(result.next_action.code, "open_repository_operation");
  assert.equal(target.calls.some((call) => call.operation === "revise"), false);
});

test("Catalog success followed by Delivery failure is explicit partial failure", async () => {
  const target = harness({ deliveryFailure: true });
  const result = await target.service.applyCommand({
    callerId: "governance-operations-console",
    deliveryId: "delivery-886",
    command: command({
      operation: {
        type: "link_repository",
        payload: {
          work_item_id: "work-item-1028",
          owner_repo: "operator-orchestration-service",
          catalog_item_id: "owner-repo",
          catalog_request: catalogRequest(),
        },
      },
    }),
  });
  assert.equal(result.status, "partial_failure");
  assert.equal(result.next_action.code, "reconcile_repository_link");
  assert.equal(target.calls.filter((call) => call.operation === "catalog").length, 1);
});

test("Repository link returns one correlation-bound Catalog and Delivery readback", async () => {
  const target = harness();
  const linked = await target.service.applyCommand({
    callerId: "governance-operations-console",
    deliveryId: "delivery-886",
    command: command({
      operation: {
        type: "link_repository",
        payload: {
          work_item_id: "work-item-1028",
          owner_repo: "operator-orchestration-service",
          catalog_item_id: "owner-repo",
          catalog_request: catalogRequest(),
        },
      },
    }),
  });

  assert.equal(linked.status, "applied");
  assert.equal(
    linked.event.effect.reconciliation.correlation_id,
    "delivery-change-command:1028-1",
  );
  assert.equal(
    linked.event.effect.reconciliation.owner_repo,
    "operator-orchestration-service",
  );
  assert.equal(
    linked.event.effect.reconciliation.catalog_receipt_ref,
    "openproject://delivery-catalog/receipts/catalog-mutation-1",
  );
});

test("Catalog success with incomplete Delivery readback is explicit partial failure", async () => {
  const target = harness({ deliveryReadbackMismatch: true });
  const result = await target.service.applyCommand({
    callerId: "governance-operations-console",
    deliveryId: "delivery-886",
    command: command({
      operation: {
        type: "link_repository",
        payload: {
          work_item_id: "work-item-1028",
          owner_repo: "operator-orchestration-service",
          catalog_item_id: "owner-repo",
          catalog_request: catalogRequest(),
        },
      },
    }),
  });

  assert.equal(result.status, "partial_failure");
  assert.equal(
    result.event.effect.error.code,
    "delivery_change_repository_readback_incomplete",
  );
  assert.equal(result.next_action.code, "reconcile_repository_link");
});

test("Rollback without a proven inverse is rejected without hidden mutation", async () => {
  const target = harness();
  const result = await target.service.applyCommand({
    callerId: "governance-operations-console",
    deliveryId: "delivery-886",
    command: command({
      operation: {
        type: "rollback_change",
        payload: {
          target_event_ref: "delivery-change-event:earlier-command",
          reason: "Operator rejected the prior effect.",
        },
      },
    }),
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.event.rollback.mode, "not_supported");
  assert.equal(target.calls.some((call) => call.operation === "revise"), false);
});

test("accepted intent prevents blind replay after terminal evidence loss", async () => {
  const target = harness({ terminalEventFailure: true });
  await assert.rejects(target.service.applyCommand({
    callerId: "governance-operations-console",
    command: command(),
    deliveryId: "delivery-886",
  }), { code: "delivery_change_dependency_failed" });
  await assert.rejects(
    target.service.applyCommand({
      callerId: "governance-operations-console",
      command: command(),
      deliveryId: "delivery-886",
    }),
    (error) => error instanceof DeliveryChangeServiceError &&
      error.code === "delivery_change_reconciliation_required",
  );
  assert.equal(target.calls.filter((call) => call.operation === "revise").length, 1);
});

for (const [type, payload, dispatched] of [
  ["add_work_item", {
    parent_work_item_id: "work-item-1028",
    type: "Task",
    subject: "Add proof task",
  }, "add"],
  ["move_work_item", {
    work_item_id: "work-item-1028",
    new_parent_work_item_id: "work-item-911",
  }, "move"],
  ["remove_work_item", {
    work_item_id: "work-item-1028",
    retirement_reason: "The work is no longer required.",
  }, "parking"],
  ["manage_dependency", {
    action: "set",
    target_work_item_id: "work-item-1028",
    depends_on_work_item_id: "work-item-1027",
  }, "dependency"],
  ["manage_blocker", {
    action: "set",
    work_item_id: "work-item-1028",
  }, "blocker"],
  ["manage_parking", {
    action: "park",
    work_item_id: "work-item-1028",
    park_decision: "defer",
    park_reason: "Wait for an external decision.",
  }, "parking"],
]) {
  test(`${type} composes the existing Delivery authority`, async () => {
    const target = harness();
    const result = await target.service.applyCommand({
      callerId: "governance-operations-console",
      deliveryId: "delivery-886",
      command: command({ operation: { type, payload } }),
    });
    assert.equal(result.status, "applied");
    assert.equal(target.calls.filter((call) => call.operation === dispatched).length, 1);
  });
}
