import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  createCapturePayload,
  createNodeRequestImpl,
  createOpenProjectClient,
  currentDeliveryArtReferenceFromDescription,
  mapWorkPackageToIdeaRecord,
  syncExecutionContextSection,
} from "../src/openproject-client.js";
import { readMarkdownSections } from "../src/delivery-narrative.js";
import { OpenProjectError } from "../src/errors.js";
import { createDeliveryService } from "../src/delivery-service.js";
import { createRefinementActivities } from "../src/refinement/activities.js";
import {
  DELIVERY_ACTIVE_STATUSES,
  DELIVERY_BACKLOG_ITERATION_LABEL,
  DELIVERY_PI_ITERATION_ALLOWED_PREFIX_TEMPLATES,
  DELIVERY_PLANNING_WORKFLOW,
  DELIVERY_TARGET_PI_REQUIRED_TYPES,
  deliveryIterationMatchesTargetPi,
  validateDeliveryPlanningState,
} from "../src/delivery-taxonomy.js";
import {
  DELIVERY_INITIATIVE_FAMILY_FIELD_NAME,
  DELIVERY_INITIATIVE_LINEAGE_WORKFLOW,
  DELIVERY_LINEAGE_ROLE_FIELD_NAME,
  validateDeliveryInitiativeLineageState,
} from "../src/delivery-initiative-lineage.js";
import {
  DELIVERY_PM2_CLOSING_PHASE,
  DELIVERY_RETIRED_STATUS,
  evaluateDeliveryInitiativeReviewState,
} from "../src/delivery-initiative-review.js";

test("operating status counts read the same native page as the retained inventory grows", async () => {
  const names = ["new", "ready", "in-progress", "blocked", "parked", "done", "retired"];
  const statuses = names.map((name, index) => ({ id: index + 1, name }));
  const reads = [];
  let retainedSize = 241;
  const client = createOpenProjectClient({ config, async fetchImpl(url, options) {
    assert.equal(options.method, "GET");
    const path = new URL(url);
    if (path.pathname === "/api/v3/statuses") return Response.json({ _embedded: { elements: statuses } });
    assert.match(path.pathname, /workspace-delivery-art\/work_packages$/);
    const [{ type }, { status }] = JSON.parse(path.searchParams.get("filters"));
    assert.deepEqual(type.values, [String(config.deliveryTopLevelTypeId)]);
    const selects = status.operator === "=";
    const roots = [
      ...["new", "in-progress", "blocked", "parked"],
      ...Array.from({ length: retainedSize }, (_, index) => index % 2 ? "retired" : "done"),
    ].map((name, index) => ({
      id: index + 1, _links: { type: { title: "Epic" }, status: { title: name } },
    }));
    const matches = roots.filter(row => status.values.includes(String(names.indexOf(row._links.status.title) + 1)) === selects);
    const offset = Number(path.searchParams.get("offset"));
    const size = Number(path.searchParams.get("pageSize"));
    const elements = matches.slice((offset - 1) * size, offset * size);
    reads.push({ offset, total: matches.length });
    return Response.json({ total: matches.length, count: elements.length, offset, _embedded: { elements } });
  } });
  const service = createDeliveryService({ openProjectClient: client });
  const first = await service.readDeliveryOperatingSummary();
  retainedSize = 2441;
  const second = await service.readDeliveryOperatingSummary();
  assert.deepEqual(reads, [{ offset: 1, total: 4 }, { offset: 1, total: 4 }]);
  assert.deepEqual(second, first);
  const retained = await service.readDeliveryRetainedSummary();
  assert.deepEqual(retained.counts, { done: 1221, retired: 1220 });
  retainedSize = 8193;
  await assert.rejects(service.readDeliveryRetainedSummary(), /coverage could not be verified/);
  assert.equal(reads.at(-1).offset, 1);
});

const config = {
  apiToken: "test-token",
  baseUrl: "http://example.test",
  capturedStatusId: 81,
  customFieldDeliveryRefId: 11,
  deliveryCustomFieldOriginIdeaRefId: 12,
  deliveryCustomFieldPm2PhaseId: 13,
  deliveryCustomFieldTargetPiId: 14,
  deliveryNewStatusId: 88,
  deliveryProjectIdentifier: "workspace-delivery-art",
  deliveryTopLevelTypeId: 51,
  triagedStatusId: 82,
  parkedStatusId: 83,
  acceptedStatusId: 85,
  rejectedStatusId: 80,
  implementedStatusId: 86,
  customFieldAffectedScopeId: 4,
  customFieldAiAssistLaneId: 9,
  customFieldSuspectedOwnerId: 3,
  customFieldSourceReferenceId: 2,
  customFieldSourceSurfaceId: 1,
  customFieldTriageConfidenceId: 8,
  customFieldTrustBoundaryAreasId: 5,
  customFieldProposalWorkflowStateId: 52,
  hostHeader: "example.test",
  ideaTypeId: 41,
  projectIdentifier: "workspace-proposals",
};

test("PI index uses native child assignments and resolves their exact Epic ancestor", async () => {
  const rows = [
    {id:11, parent:1, type:"Feature", pi:"PI-2026-02"},
    {id:12, parent:11, type:"User story", pi:"PI-2026-01"},
    {id:20, parent:2, type:"Defect", pi:null},
    {id:21, parent:2, type:"Risk", pi:"PI-2026-01"},
    {id:30, parent:3, type:"Feature", pi:"PI-2026-03"},
  ];
  let reads=0;
  const client=createOpenProjectClient({config,async fetchImpl(url,options) {
    reads++;
    assert.equal(options.method,"GET");
    const parsed=new URL(url);
    assert.equal(parsed.pathname,"/api/v3/projects/workspace-delivery-art/work_packages");
    assert.deepEqual(JSON.parse(parsed.searchParams.get("filters")),[{ancestor:{operator:"=",values:["1","2","3"]}}]);
    return new Response(JSON.stringify({count:rows.length,total:rows.length,_embedded:{elements:rows.map(row=>({
      id:row.id, customField14:row.pi,
      _links:{type:{title:row.type},parent:{href:`/api/v3/work_packages/${row.parent}`}},
    }))}}));
  }});
  const index=await client.readDeliveryPlanningIndex({recordIds:[1,2,3]});
  assert.deepEqual([...index.projectsByPI.get("PI-2026-01")],[1]);
  assert.deepEqual([...index.projectsByPI.get("PI-2026-03")],[3]);
  assert.deepEqual([...index.unassigned],[2]);
  assert.equal(reads,1);
  rows.push({id:40,parent:4,type:"Feature",pi:null});
  await assert.rejects(client.readDeliveryPlanningIndex({recordIds:[1,2,3]}),{details:"delivery_planning_scope_invalid"});
});

test("Delivery status read stays bounded and rejects cross-project work items", async () => {
  const calls = [];
  let projectId = 4;
  let status = "in-progress";
  const client = createOpenProjectClient({
    config,
    async fetchImpl(url) {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname === "/api/v3/projects/workspace-delivery-art") {
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 4 }) };
      }
      if (pathname === "/api/v3/work_packages/1109") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            id: 1109,
            _links: {
              project: { href: `/api/v3/projects/${projectId}` },
              status: { title: status },
            },
          }),
        };
      }
      throw new Error(`Unexpected full-project read: ${pathname}`);
    },
  });

  assert.deepEqual(await client.getDeliveryWorkItemStatus({ recordId: 1109 }), {
    recordId: 1109,
    status: "in-progress",
  });
  assert.deepEqual(calls, [
    "/api/v3/projects/workspace-delivery-art",
    "/api/v3/work_packages/1109",
  ]);

  projectId = 5;
  await assert.rejects(
    client.getDeliveryWorkItemStatus({ recordId: 1109 }),
    { errorClass: "not_found" },
  );
  status = "";
  projectId = 4;
  await assert.rejects(
    client.getDeliveryWorkItemStatus({ recordId: 1109 }),
    /no authoritative status/,
  );
  assert.equal(calls.filter((call) => call.includes("/projects/")).length, 1);
});

test("Work Design source revision is a read-only OpenProject lockVersion projection", async () => {
  const client = createOpenProjectClient({
    config,
    async fetchImpl(url, options) {
      assert.equal(options.method, "GET");
      assert.equal(new URL(url).pathname, "/api/v3/work_packages/908");
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ id: 908, lockVersion: 17 });
        },
      };
    },
  });

  assert.deepEqual(
    await client.getWorkDesignSourceRevision({ recordId: 908 }),
    {
      recordId: 908,
      recordRef: "openproject://work_packages/908",
      sourceRevision: "version-17",
    },
  );
});

test("Work Design application evidence uses authenticated OpenProject activities", async () => {
  const requests = [];
  const jsonResponse = (payload) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  const client = createOpenProjectClient({
    config,
    async fetchImpl(url, options) {
      const parsedUrl = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push([options.method, parsedUrl.pathname, parsedUrl.search, body]);
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/users/me") {
        return jsonResponse({
          id: 5,
          _links: { self: { href: "/api/v3/users/5" } },
        });
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/908/activities"
      ) {
        return jsonResponse({
          count: 1,
          offset: 1,
          pageSize: 100,
          total: 1,
          _embedded: {
            elements: [{
              id: 401,
              version: 18,
              comment: { raw: "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {}" },
              createdAt: "2026-08-25T03:10:00Z",
              _links: { user: { href: "/api/v3/users/5" } },
            }],
          },
        });
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/908/activities"
      ) {
        return jsonResponse({
          id: 402,
          version: 19,
          comment: body.comment,
          createdAt: "2026-08-25T03:11:00Z",
          _links: { user: { href: "/api/v3/users/5" } },
        });
      }
      throw new Error(`unexpected request ${options.method} ${parsedUrl.pathname}`);
    },
  });

  assert.equal(
    await client.getWorkDesignAutomationUserRef(),
    "/api/v3/users/5",
  );
  const activities = await client.listWorkDesignApplicationActivities({
    offset: 1,
    pageSize: 100,
    recordId: 908,
  });
  assert.equal(activities.items[0].comment, "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {}");
  const recorded = await client.addWorkDesignApplicationEvent({
    raw: "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {\"schema_version\":1}",
    recordId: 908,
  });
  assert.equal(recorded.id, 402);

  const listRequest = requests.find(
    ([method, pathname]) =>
      method === "GET" && pathname.endsWith("/activities"),
  );
  assert.equal(listRequest[2], "?offset=1&pageSize=100");
  const writeRequest = requests.find(
    ([method, pathname]) =>
      method === "POST" && pathname.endsWith("/activities"),
  );
  assert.equal(writeRequest[2], "?notify=false");
  assert.deepEqual(writeRequest[3], {
    comment: { raw: "OOS_WORK_DESIGN_APPLICATION_EVENT_V1 {\"schema_version\":1}" },
  });
});

test("Refinement receipts reuse authenticated activities without a new writable field", async () => {
  const requests = [];
  const jsonResponse = (payload) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  const client = createOpenProjectClient({
    config,
    async fetchImpl(url, options) {
      const parsedUrl = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push([options.method, parsedUrl.pathname, parsedUrl.search, body]);
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/users/me") {
        return jsonResponse({
          id: 5,
          _links: { self: { href: "/api/v3/users/5" } },
        });
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/908/activities"
      ) {
        return jsonResponse({
          count: 1,
          offset: 1,
          pageSize: 100,
          total: 1,
          _embedded: {
            elements: [{
              id: 501,
              version: 20,
              comment: { raw: "OOS_REFINEMENT_RECEIPT_EVENT_V1 {}" },
              createdAt: "2026-08-26T02:10:00Z",
              _links: { user: { href: "/api/v3/users/5" } },
            }],
          },
        });
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/908/activities"
      ) {
        return jsonResponse({
          id: 502,
          version: 21,
          comment: body.comment,
          createdAt: "2026-08-26T02:11:00Z",
          _links: { user: { href: "/api/v3/users/5" } },
        });
      }
      throw new Error(`unexpected request ${options.method} ${parsedUrl.pathname}`);
    },
  });

  assert.equal(
    await client.getRefinementAutomationUserRef(),
    "/api/v3/users/5",
  );
  const activities = await client.listRefinementActivities({
    offset: 1,
    pageSize: 100,
    recordId: 908,
  });
  assert.equal(activities.items[0].comment, "OOS_REFINEMENT_RECEIPT_EVENT_V1 {}");
  const recorded = await client.addRefinementReceiptEvent({
    raw: "OOS_REFINEMENT_RECEIPT_EVENT_V1 {\"schema_version\":1}",
    recordId: 908,
  });
  assert.equal(recorded.id, 502);

  const listRequest = requests.find(
    ([method, pathname]) =>
      method === "GET" && pathname.endsWith("/activities"),
  );
  assert.equal(listRequest[2], "?offset=1&pageSize=100");
  const writeRequest = requests.find(
    ([method, pathname]) =>
      method === "POST" && pathname.endsWith("/activities"),
  );
  assert.equal(writeRequest[2], "?notify=false");
  assert.deepEqual(writeRequest[3], {
    comment: { raw: "OOS_REFINEMENT_RECEIPT_EVENT_V1 {\"schema_version\":1}" },
  });
});

test("Delivery closeout events reuse the existing writable activity comment", async () => {
  const requests = [];
  const jsonResponse = (payload) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  const client = createOpenProjectClient({
    config,
    async fetchImpl(url, options) {
      const parsedUrl = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push([options.method, parsedUrl.pathname, parsedUrl.search, body]);
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/users/me") {
        return jsonResponse({
          id: 5,
          _links: { self: { href: "/api/v3/users/5" } },
        });
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/886/activities"
      ) {
        return jsonResponse({
          count: 1,
          offset: 1,
          pageSize: 100,
          total: 1,
          _embedded: {
            elements: [{
              id: 601,
              version: 22,
              comment: { raw: "OOS_DELIVERY_CLOSEOUT_EVENT_V1 {}" },
              createdAt: "2026-08-29T00:00:00Z",
              _links: { user: { href: "/api/v3/users/5" } },
            }],
          },
        });
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/886/activities"
      ) {
        return jsonResponse({
          id: 602,
          version: 23,
          comment: body.comment,
          createdAt: "2026-08-29T00:00:01Z",
          _links: { user: { href: "/api/v3/users/5" } },
        });
      }
      throw new Error(`unexpected request ${options.method} ${parsedUrl.pathname}`);
    },
  });

  assert.equal(
    await client.getDeliveryCloseoutAutomationUserRef(),
    "/api/v3/users/5",
  );
  const activities = await client.listDeliveryCloseoutActivities({
    offset: 1,
    pageSize: 100,
    recordId: 886,
  });
  assert.equal(activities.items[0].comment, "OOS_DELIVERY_CLOSEOUT_EVENT_V1 {}");
  const recorded = await client.addDeliveryCloseoutEvent({
    raw: "OOS_DELIVERY_CLOSEOUT_EVENT_V1 {\"schema_version\":1}",
    recordId: 886,
  });
  assert.equal(recorded.id, 602);

  const listRequest = requests.find(
    ([method, pathname]) =>
      method === "GET" && pathname.endsWith("/activities"),
  );
  assert.equal(listRequest[2], "?offset=1&pageSize=100");
  const writeRequest = requests.find(
    ([method, pathname]) =>
      method === "POST" && pathname.endsWith("/activities"),
  );
  assert.equal(writeRequest[2], "?notify=false");
  assert.deepEqual(writeRequest[3], {
    comment: {
      raw: "OOS_DELIVERY_CLOSEOUT_EVENT_V1 {\"schema_version\":1}",
    },
  });
});

test("Proposal transport persists state with optimistic concurrency and journals events", async () => {
  const requests = [];
  const workPackage = {
    id: 851,
    lockVersion: 18,
    subject: "Live Proposal integration",
    description: {
      format: "markdown",
      raw: [
        "## Captured idea",
        "",
        "Build the live Proposal integration.",
        "",
        "## Discussion excerpt or source context",
        "",
        "- source surface: governance-operations-console",
        "- source ref: `source-v1:{\"surface\":\"governance-operations-console\"}`",
        "- operator id: operator:workspace-owner",
        "- operator handle: @mfshaf7",
        "",
        "## Triage summary",
        "",
        "Ready for disposition.",
        "",
        "## Operator decision notes",
        "",
        "_Pending operator decision._",
        "",
        "## Internal evaluation",
        "",
        "_No internal evaluation recorded._",
      ].join("\n"),
    },
    customField1: "governance-operations-console",
    customField2: "source-v1:{\"surface\":\"governance-operations-console\"}",
    customField52: { format: "markdown", raw: "{\"schema_version\":1}" },
    _links: { status: { title: "triaged" } },
    createdAt: "2026-08-16T02:00:00Z",
    updatedAt: "2026-08-16T03:10:00Z",
  };
  const jsonResponse = (payload) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push([options.method, parsedUrl.pathname, parsedUrl.search, body]);
      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/851") {
        return jsonResponse(workPackage);
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/851/activities"
      ) {
        return jsonResponse({
          id: 301,
          version: 18,
          comment: body.comment,
          createdAt: "2026-08-16T03:10:00Z",
          _links: { user: { href: "/api/v3/users/5" } },
        });
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/851/activities"
      ) {
        return jsonResponse({
          count: 1,
          offset: 1,
          pageSize: 100,
          total: 1,
          _embedded: {
            elements: [{
              id: 301,
              version: 18,
              comment: { raw: "OOS_PROPOSAL_EVENT_V1 {}" },
              createdAt: "2026-08-16T03:10:00Z",
              _links: { user: { href: "/api/v3/users/5" } },
            }],
          },
        });
      }
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/users/me") {
        return jsonResponse({ id: 5, _links: { self: { href: "/api/v3/users/5" } } });
      }
      throw new Error(`unexpected request ${options.method} ${parsedUrl.pathname}`);
    },
  });
  const currentRecord = mapWorkPackageToIdeaRecord(config, workPackage);
  const workflowState = {
    schema_version: 1,
    proposal_id: "idea-851",
    status: "triaged",
    triage: { summary: "Ready for disposition." },
    disposition: null,
    handoff: null,
    last_accepted_command: null,
    receipts: [],
    updated_at: "2026-08-16T03:10:00Z",
  };

  const updated = await client.applyProposalWorkflowMutation({
    currentRecord,
    expectedLockVersion: 17,
    recordId: 851,
    status: "triaged",
    triageSummary: "Ready for disposition.",
    workflowState,
  });
  const comment = await client.addProposalEvent({ recordId: 851, raw: "event-json" });
  const activities = await client.listProposalActivities({ recordId: 851 });
  const userRef = await client.getProposalAutomationUserRef();

  assert.equal(updated.lockVersion, 18);
  assert.equal(comment.userRef, "/api/v3/users/5");
  assert.equal(activities.items[0].comment, "OOS_PROPOSAL_EVENT_V1 {}");
  assert.equal(userRef, "/api/v3/users/5");
  const patchRequest = requests.find(([method]) => method === "PATCH");
  assert.equal(patchRequest[3].lockVersion, 17);
  assert.deepEqual(patchRequest[3]._links.status, { href: "/api/v3/statuses/82" });
  assert.equal(
    patchRequest[3].customField52.raw,
    JSON.stringify(workflowState),
  );
  const commentRequest = requests.find(
    ([method, pathname]) => method === "POST" && pathname.endsWith("/activities"),
  );
  assert.equal(commentRequest[2], "?notify=false");
  assert.deepEqual(commentRequest[3], { comment: { raw: "event-json" } });
});

function deliveryVersionSchema() {
  return {
    _links: {
      allowedValues: [
        { href: "/api/v3/versions/pi-2026-02", title: "PI-2026-02" },
        { href: "/api/v3/versions/pi-2026-03", title: "PI-2026-03" },
        {
          href: "/api/v3/versions/not-yet-committed",
          title: "Not yet committed to a PI",
        },
        { href: "/api/v3/versions/retired-scope", title: "Retired scope" },
      ],
    },
  };
}

function readOnlyEmbeddedDeliveryVersionSchema() {
  return {
    writable: false,
    _embedded: {
      allowedValues: [
        {
          _links: {
            self: {
              href: "/api/v3/versions/pi-2026-02",
              title: "PI-2026-02",
            },
          },
          name: "PI-2026-02",
        },
      ],
    },
  };
}

test("getDeliveryWorkItemContinuationContext exposes compact narrative metadata for WGCF readiness", async () => {
  const featureDescription = [
    "## What This Enables",
    "",
    "WGCF readiness can evaluate Feature closeout from compact broker context.",
    "",
    "## Benefit Hypothesis",
    "",
    "The operator can close stale-open Feature work without raw description projection.",
    "",
    "## Scope Boundaries",
    "",
    "Only heading metadata is projected; raw description body stays out of the continuation packet.",
    "",
    "## Evidence Expectation",
    "",
    "The continuation target includes headings and description presence.",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `workspace-governance-control-fabric`",
    "- Parent item: #498 Optimize governance validator invocation and ART integration through WGCF",
    "- Delivery team: `Platform Architecture`",
    "- Iteration: `PI-2026-03 / Iteration 1`",
    "",
    "## Operator work notes",
    "",
    "- Narrative repaired before stale-open closeout.",
  ].join("\n");
  const fieldSchema = {
    customField14: {
      location: "payload",
      name: "Target PI",
      type: "String",
      writable: true,
    },
    customField29: {
      location: "payload",
      name: "Execution Classification",
      type: "String",
      writable: true,
    },
    customField30: {
      location: "payload",
      name: "Owner Repo",
      type: "String",
      writable: true,
    },
    customField31: {
      location: "payload",
      name: "Delivery Team",
      type: "String",
      writable: true,
    },
    customField32: {
      location: "payload",
      name: "Iteration",
      type: "String",
      writable: true,
    },
  };
  const typeValues = [
    "Feature",
    "Milestone",
    "PI Objective",
    "Risk",
    "User story",
    "Defect",
    "Task",
    "Epic",
  ].map((title, index) => ({
    href: `/api/v3/types/${index + 1}`,
    title,
  }));
  const workPackages = [
    {
      _links: {
        status: { title: "in-progress" },
        type: { title: "Epic" },
      },
      customField14: "PI-2026-03",
      customField30: "workspace-governance-control-fabric",
      description: { raw: "## Outcome\n\nOptimize WGCF ART integration." },
      id: 498,
      lockVersion: 1,
      subject: "Optimize governance validator invocation and ART integration through WGCF",
      updatedAt: "2026-05-01T13:00:00Z",
    },
    {
      _links: {
        parent: { href: "/api/v3/work_packages/498" },
        status: { title: "ready" },
        type: { title: "Feature" },
      },
      customField14: "PI-2026-03",
      customField29: "Enabler",
      customField30: "workspace-governance-control-fabric",
      customField31: "Platform Architecture",
      customField32: "PI-2026-03 / Iteration 1",
      description: { raw: featureDescription },
      id: 540,
      lockVersion: 2,
      subject: "Enabler: Deliver operator surfaces for WGCF validation and ART readiness",
      updatedAt: "2026-05-01T13:08:47Z",
    },
    {
      _links: {
        parent: { href: "/api/v3/work_packages/540" },
        status: { title: "done" },
        type: { title: "User story" },
      },
      customField14: "PI-2026-03",
      customField29: "Enabler",
      customField30: "workspace-governance-control-fabric",
      customField31: "Platform Architecture",
      customField32: "PI-2026-03 / Iteration 1",
      description: { raw: "## Completion Summary\n\nDone." },
      id: 541,
      lockVersion: 3,
      subject: "Enabler: Define WGCF operator flows",
      updatedAt: "2026-05-01T13:02:00Z",
    },
    {
      _links: {
        parent: { href: "/api/v3/work_packages/540" },
        status: { title: "ready" },
        type: { title: "Defect" },
      },
      customField14: "PI-2026-03",
      customField30: "workspace-governance-control-fabric",
      customField31: "Platform Architecture",
      customField32: "PI-2026-03 / Iteration 1",
      description: {
        raw: [
          "## Problem",
          "",
          "The closeout projection is incomplete.",
          "",
          "## Execution Context",
          "",
          "- Owner repo: `workspace-governance-control-fabric`",
          "- Parent item: #540",
          "- Delivery team: `Platform Architecture`",
          "- Iteration: `PI-2026-03 / Iteration 1`",
        ].join("\n"),
      },
      id: 542,
      lockVersion: 4,
      subject: "Defect: Reject weak completion narrative before mutation",
      updatedAt: "2026-05-01T13:09:00Z",
    },
  ];
  const jsonResponse = (payload) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const filters = JSON.parse(parsedUrl.searchParams.get("filters") ?? "[]");
        const filterName = Object.keys(filters[0] ?? {})[0];
        const elements = filterName === "id" ? [workPackages[0]] : workPackages.slice(1);
        return jsonResponse({
          _embedded: {
            elements,
          },
          count: elements.length,
          total: elements.length,
        });
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/498"
      ) {
        return jsonResponse(workPackages[0]);
      }

      if (
        options.method === "GET" &&
        ["/api/v3/work_packages/540", "/api/v3/work_packages/542"].includes(
          parsedUrl.pathname,
        )
      ) {
        const recordId = Number(parsedUrl.pathname.split("/").at(-1));
        return jsonResponse(workPackages.find((entry) => entry.id === recordId));
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/498/form"
      ) {
        return jsonResponse({
          _embedded: {
            schema: fieldSchema,
          },
        });
      }

      if (
        options.method === "POST" &&
        ["/api/v3/work_packages/540/form", "/api/v3/work_packages/542/form"].includes(
          parsedUrl.pathname,
        )
      ) {
        const doneAvailable = parsedUrl.pathname.endsWith("/540/form");
        return jsonResponse({
          _embedded: {
            schema: {
              customField88: {
                name: "PI Objective Review Outcome", type: "CustomOption", writable: true,
                _links: { allowedValues: [
                  { href: "/api/v3/custom_options/801", title: "Achieved" },
                  { href: "/api/v3/custom_options/802", title: "Partially achieved" },
                ] },
              },
              status: {
                _links: {
                  allowedValues: doneAvailable
                    ? [{ href: "/api/v3/statuses/12", title: "Done" }]
                    : [{ href: "/api/v3/statuses/3", title: "In progress" }],
                },
              },
            },
          },
        });
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return jsonResponse({
          _embedded: {
            schema: {
              ...fieldSchema,
              type: {
                _links: {
                  allowedValues: typeValues,
                },
              },
            },
          },
        });
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return jsonResponse({
          _embedded: {
            elements: [],
          },
          count: 0,
          total: 0,
        });
      }

      throw new Error(`unexpected request ${options.method} ${parsedUrl.pathname}`);
    },
  });

  const result = await client.getDeliveryWorkItemContinuationContext({ recordId: 540 });
  const target = result.continuationContext.target_item;

  assert.equal(target.description_present, true);
  assert.equal(target.completion_narrative_contract_satisfied, true);
  assert.deepEqual(target.completion_narrative_contract_issues, []);
  assert.equal(target.completion_status_transition_available, true);
  assert.equal(target.ready_contract_satisfied, false);
  assert.equal(target.ready_contract_missing_fields.includes("Acceptance Criteria"), true);
  assert.equal(result.continuationContext.summary.open_descendant_count, 1);
  assert.deepEqual(target.description_headings, [
    "What This Enables",
    "Benefit Hypothesis",
    "Scope Boundaries",
    "Evidence Expectation",
    "Execution Context",
    "Operator work notes",
  ]);
  assert.equal(
    result.continuationContext.planning_contract.workflow_id,
    "delivery-art-planning-workflow",
  );
  assert.equal(
    result.continuationContext.planning_contract.pi_lifecycle.commitment_rules
      .item_count_never_triggers_new_pi,
    true,
  );
  assert.equal(Object.hasOwn(target, "description"), false);
  assert.equal(result.continuationContext.previously_completed_related_items.length, 1);
  const completedFeature = workPackages.find(entry => entry.id === 540);
  completedFeature._links.status.title = "done";
  completedFeature.description.raw += "\n\n## Completion Summary\n\nThe reviewed outcome was recorded.\n\n## Changed Surfaces\n\n- Recorded the approved change.";
  const closed = await client.getDeliveryWorkItemContinuationContext({ recordId: 540, includeRecordedCompletion: true });
  assert.deepEqual(closed.continuationContext.recorded_completion, {
    "Completion Summary": "The reviewed outcome was recorded.",
    "Changed Surfaces": "- Recorded the approved change.",
  });
  const compact = await client.getDeliveryWorkItemContinuationContext({ recordId: 540 });
  assert.equal(compact.continuationContext.recorded_completion, undefined);

  const invalidResult = await client.getDeliveryWorkItemContinuationContext({ recordId: 542 });
  const invalidTarget = invalidResult.continuationContext.target_item;
  assert.equal(invalidTarget.completion_narrative_contract_satisfied, false);
  assert.equal(invalidTarget.completion_status_transition_available, false);
  assert.match(
    invalidTarget.completion_narrative_contract_issues.join("\n"),
    /Narrative headings: What This Corrects, Why This Matters Now, Evidence Expectation/,
  );
  // Native outcomes are operator configuration, not a Console-owned enum.
  workPackages.find(entry => entry.id === 542)._links.type.title = "PI Objective";
  const piResult = await client.getDeliveryWorkItemContinuationContext({ recordId: 542 });
  assert.deepEqual(piResult.continuationContext.target_item.pi_objective_review_outcome_options,
    ["Achieved", "Partially achieved"]);
  assert.equal(Object.hasOwn(piResult.continuationContext.target_item, "formPayload"), false);
});

test("delivery planning workflow mirror exposes the canonical gate metadata", () => {
  assert.equal(
    DELIVERY_PLANNING_WORKFLOW.workflow_id,
    "delivery-art-planning-workflow",
  );
  assert.equal(
    DELIVERY_BACKLOG_ITERATION_LABEL,
    "Not committed to a PI iteration yet.",
  );
  assert.ok(DELIVERY_ACTIVE_STATUSES.has("ready"));
  assert.ok(DELIVERY_TARGET_PI_REQUIRED_TYPES.has("PI Objective"));
  assert.equal(DELIVERY_TARGET_PI_REQUIRED_TYPES.has("User story"), false);
  assert.deepEqual(DELIVERY_PLANNING_WORKFLOW.pi_lifecycle.states, [
    "planning",
    "active",
    "closing",
    "closed",
  ]);
  assert.ok(
    DELIVERY_PI_ITERATION_ALLOWED_PREFIX_TEMPLATES.includes("<target_pi> / "),
  );
  assert.ok(
    deliveryIterationMatchesTargetPi({
      iteration: "PI-2026-03 / Iteration 1",
      targetPi: "PI-2026-03",
    }),
  );
  assert.equal(
    deliveryIterationMatchesTargetPi({
      iteration: "PI-2026-02 / Iteration 1",
      targetPi: "PI-2026-03",
    }),
    false,
  );
  const projectionGate = DELIVERY_PLANNING_WORKFLOW.control_gates.find(
    (gate) => gate.id === "projection-affecting-mutations-require-view-sync",
  );
  assert.equal(projectionGate.control_type, "operator");
  assert.match(projectionGate.rule, /roadmap version projection/);
  assert.match(projectionGate.rule, /external roadmap version projection reconciliation/);
  assert.ok(
    projectionGate.enforcement_surfaces.includes(
      "operator-orchestration-service/src/art-cli.js",
    ),
  );
  assert.ok(
    projectionGate.enforcement_surfaces.includes(
      "openproject_sync_delivery_art_views_runner.rb",
    ),
  );
  const lifecycleGate = DELIVERY_PLANNING_WORKFLOW.control_gates.find(
    (gate) => gate.id === "target-pi-iteration-must-align-with-pi-lifecycle",
  );
  assert.equal(lifecycleGate.control_type, "machine");
  assert.match(lifecycleGate.rule, /same Target PI/);
});

test("delivery planning state allows new planned backlog user stories", () => {
  assert.doesNotThrow(() =>
    validateDeliveryPlanningState({
      iteration: DELIVERY_BACKLOG_ITERATION_LABEL,
      status: "new",
      targetPi: null,
      typeName: "User story",
    }),
  );

  assert.throws(
    () =>
      validateDeliveryPlanningState({
        iteration: DELIVERY_BACKLOG_ITERATION_LABEL,
        status: "ready",
        targetPi: null,
        typeName: "User story",
      }),
    /Non-Epic work in ready, in-progress, or blocked must carry Target PI/,
  );
});

test("delivery planning state rejects Target PI iteration mismatch", () => {
  assert.doesNotThrow(() =>
    validateDeliveryPlanningState({
      iteration: "Program-wide / planning",
      status: "ready",
      targetPi: "PI-2026-03",
      typeName: "Feature",
    }),
  );

  assert.throws(
    () =>
      validateDeliveryPlanningState({
        iteration: "PI-2026-02 / Iteration 1",
        status: "ready",
        targetPi: "PI-2026-03",
        typeName: "Feature",
      }),
    /Iteration PI-2026-02 \/ Iteration 1 must align to Target PI PI-2026-03/,
  );
});

test("delivery initiative review mirror exposes the canonical closing phase", () => {
  assert.equal(DELIVERY_PM2_CLOSING_PHASE, "Closing");
  assert.equal(DELIVERY_RETIRED_STATUS, "retired");
});

test("delivery initiative lineage mirror exposes the canonical family and role fields", () => {
  assert.equal(
    DELIVERY_INITIATIVE_LINEAGE_WORKFLOW.workflow_id,
    "delivery-art-initiative-lineage",
  );
  assert.equal(DELIVERY_INITIATIVE_FAMILY_FIELD_NAME, "Initiative Family");
  assert.equal(DELIVERY_LINEAGE_ROLE_FIELD_NAME, "Lineage Role");
  assert.ok(
    DELIVERY_INITIATIVE_LINEAGE_WORKFLOW.families.some(
      (family) => family.key === "product-prototype-delivery",
    ),
  );
});

test("delivery planning state allows retired story-shaped work to clear stale Target PI", () => {
  assert.doesNotThrow(() =>
    validateDeliveryPlanningState({
      iteration: DELIVERY_BACKLOG_ITERATION_LABEL,
      status: "retired",
      targetPi: null,
      typeName: "User story",
    }),
  );

  assert.throws(
    () =>
      validateDeliveryPlanningState({
        iteration: "PI-2026-03 / Iteration 1",
        status: "retired",
        targetPi: null,
        typeName: "User story",
      }),
    /without Target PI cannot use non-backlog Iteration/,
  );
});

test("delivery initiative lineage allows only the new Initiating shell to remain unclassified", () => {
  assert.doesNotThrow(() =>
    validateDeliveryInitiativeLineageState({
      pm2Phase: "Initiating",
      status: "new",
      targetPi: null,
    }),
  );

  assert.throws(
    () =>
      validateDeliveryInitiativeLineageState({
        pm2Phase: "Planning",
        status: "new",
        targetPi: "PI-2026-03",
      }),
    /Initiative Family is required/,
  );
});

test("evaluateDeliveryInitiativeReviewState requires system demo and clean execution for Closing", () => {
  const result = evaluateDeliveryInitiativeReviewState({
    epic: {
      inspect_and_adapt_actions_present: false,
      pm2_phase: "Executing",
      system_demo_evidence_present: false,
    },
    summary: {
      blocked_count: 1,
      completed_with_weak_done_narrative_count: 0,
      completed_with_weak_evidence_count: 0,
      completed_without_evidence_count: 0,
      completed_without_owner_count: 0,
      open_descendant_count: 2,
      unresolved_dependency_count: 0,
    },
  });

  assert.equal(result.closing_transition_ready, false);
  assert.deepEqual(result.closing_transition_reasons, [
    "system_demo_missing",
    "open_descendants_present",
    "blocked_items_present",
  ]);
});

test("evaluateDeliveryInitiativeReviewState requires Closing and inspect-and-adapt for done", () => {
  const result = evaluateDeliveryInitiativeReviewState({
    epic: {
      inspect_and_adapt_actions_present: false,
      pm2_phase: "Executing",
      system_demo_evidence_present: true,
    },
    summary: {
      blocked_count: 0,
      completed_with_weak_done_narrative_count: 0,
      completed_with_weak_evidence_count: 0,
      completed_without_evidence_count: 0,
      completed_without_owner_count: 0,
      open_descendant_count: 0,
      unresolved_dependency_count: 0,
    },
  });

  assert.equal(result.completion_transition_ready, false);
  assert.deepEqual(result.completion_transition_reasons, [
    "pm2_phase_not_closing",
    "inspect_and_adapt_missing",
  ]);
});

test("evaluateDeliveryInitiativeReviewState treats done narrative drift as a closeout blocker", () => {
  const result = evaluateDeliveryInitiativeReviewState({
    epic: {
      inspect_and_adapt_actions_present: true,
      pm2_phase: "Closing",
      system_demo_evidence_present: true,
    },
    summary: {
      blocked_count: 0,
      completed_with_weak_done_narrative_count: 1,
      completed_with_weak_evidence_count: 0,
      completed_without_evidence_count: 0,
      completed_without_owner_count: 0,
      open_descendant_count: 0,
      unresolved_dependency_count: 0,
    },
  });

  assert.equal(result.closing_transition_ready, false);
  assert.deepEqual(result.closing_transition_reasons, ["done_narrative_weak"]);
});

test("evaluateDeliveryInitiativeReviewState requires terminal descendants for retirement", () => {
  const result = evaluateDeliveryInitiativeReviewState({
    epic: {
      inspect_and_adapt_actions_present: false,
      pm2_phase: "Executing",
      status: "retired",
      system_demo_evidence_present: false,
    },
    summary: {
      blocked_count: 0,
      completed_with_weak_done_narrative_count: 0,
      completed_with_weak_evidence_count: 0,
      completed_without_evidence_count: 0,
      completed_without_owner_count: 0,
      open_descendant_count: 1,
      unresolved_dependency_count: 0,
    },
  });

  assert.equal(result.retirement_transition_ready, false);
  assert.deepEqual(result.retirement_transition_reasons, [
    "open_descendants_present",
    "pm2_phase_not_cleared_for_retired",
  ]);
});

test("createCapturePayload shapes the canonical capture fields", () => {
  const payload = createCapturePayload(config, {
    body: "We need a durable backlog.",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    source: {
      context_ref: {
        conversation_id: "-1002519919856",
        thread_id: "1",
      },
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "123",
      },
      surface: "telegram",
    },
    title: "Need a durable backlog",
  });

  assert.equal(payload.subject, "Need a durable backlog");
  assert.equal(payload._links.type.href, "/api/v3/types/41");
  assert.equal(payload._links.status.href, "/api/v3/statuses/81");
  assert.equal(payload.customField1, "telegram");
  assert.equal(
    payload.customField2,
    JSON.stringify({
      context_ref: {
        conversation_id: "-1002519919856",
        thread_id: "1",
      },
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "123",
      },
      surface: "telegram",
    }),
  );
  assert.match(payload.description.raw, /## Captured idea/);
  assert.match(payload.description.raw, /## Triage summary/);
});

test("captureIdea posts to the project-scoped work package endpoint", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            _links: {
              status: {
                title: "captured",
              },
            },
            id: 12,
          }),
      };
    },
  });

  const result = await client.captureIdea({
    body: "Backlog body",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    source: {
      native_ref: {
        message_id: "123",
      },
      surface: "telegram",
    },
    title: "Backlog title",
  });

  assert.equal(
    calls[0].url,
    "http://example.test/api/v3/projects/workspace-proposals/work_packages",
  );
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-token");
  assert.equal(calls[0].options.headers.Host, "example.test");
  assert.equal(result.recordRef, "openproject://work_packages/12");
  assert.equal(result.status, "captured");
});

test("captureIdea maps authorization failures to a typed backend error", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () =>
        JSON.stringify({
          errorIdentifier: "urn:openproject-org:api:v3:errors:MissingPermission",
          message: "You are not authorized to access this resource.",
        }),
    }),
  });

  await assert.rejects(
    () =>
      client.captureIdea({
        body: "Backlog body",
        operator: {
          handle: "mfshaf7",
          id: "1338752889",
        },
        source: {
          native_ref: {
            message_id: "123",
          },
          surface: "telegram",
        },
        title: "Backlog title",
      }),
    (error) =>
      error.errorClass === "authentication_failure" &&
      error.statusCode === 403,
  );
});

test("getIdea retries a recoverable network error once", async () => {
  const calls = [];
  let attempts = 0;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      if(new URL(url).pathname.startsWith("/api/v3/projects/"))return Response.json({id:7});
      calls.push({ url, options });
      attempts += 1;

      if (attempts === 1) {
        throw new Error("socket hang up");
      }

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              project:{href:"/api/v3/projects/7"},type:{href:`/api/v3/types/${config.ideaTypeId}`},
              status: {
                title: "accepted",
              },
            },
            createdAt: "2026-04-18T10:00:00Z",
            customField1: "telegram",
            customField2: JSON.stringify({
              integration_id: "default",
              native_ref: {
                command: "idea",
                message_id: "985",
              },
              surface: "telegram",
            }),
            customField11: "openproject://work_packages/77",
            description: {
              raw: [
                "## Captured idea",
                "",
                "Bounded read path",
                "",
                "## Discussion excerpt or source context",
                "",
                "- source surface: telegram",
                "- source ref: `{\"surface\":\"telegram\"}`",
                "- operator id: 1338752889",
                "- operator handle: @mfshaf7",
                "",
                "## Triage summary",
                "",
                "Needs a bounded broker workflow before later decision handling.",
                "",
                "## Operator decision notes",
                "",
                "Ready to move this into tracked delivery.",
                "",
                "## Internal evaluation",
                "",
                "_No internal evaluation recorded._",
              ].join("\n"),
            },
            id: 41,
            lockVersion: 9,
            subject: "Bounded read path",
            updatedAt: "2026-04-19T14:06:00Z",
          }),
      };
    },
  });

  const result = await client.getIdea(41);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].url, "http://example.test/api/v3/work_packages/41");
  assert.equal(result.ideaId, "idea-41");
  assert.equal(result.status, "accepted");
  assert.equal(result.deliveryRef, "openproject://work_packages/77");
});

test("listIdeas requests the latest idea work packages with bounded paging", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _embedded: {
              elements: [
                {
                  _links: {
                    status: {
                      title: "captured",
                    },
                  },
                  createdAt: "2026-04-18T11:09:24.565Z",
                  customField1: "telegram",
                  customField2: JSON.stringify({
                    integration_id: "default",
                    native_ref: {
                      command: "idea",
                      message_id: "989",
                    },
                    surface: "telegram",
                  }),
                  description: {
                    raw: "## Captured idea\n\nNeed a better status view.\n\n## Discussion excerpt or source context\n\n- source surface: telegram\n- source ref: `{\"surface\":\"telegram\"}`\n- operator id: 1338752889\n- operator handle: @mfshaf7\n\n## Triage summary\n\n_Pending triage._\n\n## Operator decision notes\n\n_Pending operator decision._",
                  },
                  id: 41,
                  subject: "Need a better status view",
                  updatedAt: "2026-04-18T11:09:24.565Z",
                },
              ],
            },
            count: 1,
            offset: 1,
            pageSize: 5,
            total: 4,
          }),
      };
    },
  });

  const result = await client.listIdeas({
    limit: 5,
    offset: 1,
  });

  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/v3/projects/workspace-proposals/work_packages");
  assert.equal(url.searchParams.get("pageSize"), "5");
  assert.equal(url.searchParams.get("offset"), "1");
  assert.equal(url.searchParams.get("sortBy"), '[["id","desc"]]');
  assert.equal(url.searchParams.get("filters"),
    JSON.stringify([{ type: { operator: "=", values: ["41"] } }]),
  );
  assert.equal(calls[0].options.method, "GET");
  assert.equal(result.total, 4);
  assert.equal(result.count, 1);
  assert.equal(result.items[0].ideaId, "idea-41");
  assert.equal(result.items[0].status, "captured");
});

test("createNodeRequestImpl passes the configured host header to the transport", async () => {
  const calls = [];
  const fakeHttp = {
    request(url, options, handler) {
      calls.push({
        agent: options.agent,
        headers: options.headers,
        method: options.method,
        url: url.toString(),
      });

      const response = new EventEmitter();
      response.statusCode = 200;

      process.nextTick(() => {
        handler(response);
        response.emit(
          "data",
          Buffer.from(JSON.stringify({ identifier: "workspace-proposals" })),
        );
        response.emit("end");
      });

      return {
        end() {},
        on(eventName, callback) {
          if (eventName === "error") {
            this._errorCallback = callback;
          }
          return this;
        },
        write() {},
      };
    },
  };

  const requestImpl = createNodeRequestImpl({ httpImpl: fakeHttp });
  const client = createOpenProjectClient({
    config: {
      ...config,
      baseUrl: "http://example.test",
    },
    requestImpl,
  });

  const result = await client.checkProjectReachability();

  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].agent, false);
  assert.equal(calls[0].headers.Host, "example.test");
  assert.equal(calls[0].url, "http://example.test/api/v3/projects/workspace-proposals");
  assert.equal(result.targetRef, "openproject://projects/workspace-proposals");
});

test("mapWorkPackageToIdeaRecord returns a normalized broker projection", () => {
  const result = mapWorkPackageToIdeaRecord(config, {
    _links: {
      customField5: [
        { href: "/api/v3/custom_options/4", title: "runtime" },
        { href: "/api/v3/custom_options/5", title: "ai" },
      ],
      customField8: { href: "/api/v3/custom_options/11", title: "medium" },
      customField9: { href: "/api/v3/custom_options/14", title: "local" },
      status: {
        title: "captured",
      },
    },
    createdAt: "2026-04-18T10:00:00Z",
    customField1: "telegram",
    customField2: JSON.stringify({
      context_ref: {
        conversation_id: "-1002519919856",
        thread_id: "1",
      },
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "985",
      },
      surface: "telegram",
    }),
    customField3: "repo:operator-orchestration-service",
    customField4: "repo:operator-orchestration-service, repo:openclaw-telegram-enhanced",
    description: {
      raw: [
        "## Captured idea",
        "",
        "Need a bounded broker-owned help surface.",
        "",
        "## Discussion excerpt or source context",
        "",
        "- source surface: telegram",
        "- source ref: `{\"surface\":\"telegram\"}`",
        "- operator id: 1338752889",
        "- operator handle: @mfshaf7",
        "",
        "## Triage summary",
        "",
        "_Pending triage._",
        "",
        "## Operator decision notes",
        "",
        "_Pending operator decision._",
        "",
        "## Internal evaluation",
        "",
        "Broker owns the canonical workflow contract and Telegram remains a thin adapter.",
      ].join("\n"),
    },
    id: 40,
    subject: "Broker help ownership is wrong",
    updatedAt: "2026-04-18T10:05:00Z",
  });

  assert.equal(result.ideaId, "idea-40");
  assert.equal(result.recordRef, "openproject://work_packages/40");
  assert.equal(result.title, "Broker help ownership is wrong");
  assert.equal(result.body, "Need a bounded broker-owned help surface.");
  assert.equal(result.status, "captured");
  assert.equal(result.operator.id, "1338752889");
  assert.equal(result.operator.handle, "mfshaf7");
  assert.equal(result.source.surface, "telegram");
  assert.equal(result.source.integration_id, "default");
  assert.equal(result.source.native_ref.message_id, "985");
  assert.equal(
    result.evaluation.suspectedOwner,
    "repo:operator-orchestration-service",
  );
  assert.deepEqual(result.evaluation.affectedScope, [
    "repo:operator-orchestration-service",
    "repo:openclaw-telegram-enhanced",
  ]);
  assert.deepEqual(result.evaluation.trustBoundaryAreas, ["runtime", "ai"]);
  assert.equal(result.evaluation.confidence, "medium");
  assert.equal(result.evaluation.aiAssistLane, "local");
  assert.equal(result.deliveryRef, null);
});

test("lookupIdeaBySource queries the project using source-identity filters", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _embedded: {
              elements: [
                {
                  _links: {
                    status: {
                      title: "captured",
                    },
                  },
                  createdAt: "2026-04-18T10:00:00Z",
                  customField1: "telegram",
                  customField2: JSON.stringify({
                    native_ref: {
                      command: "idea",
                      message_id: "985",
                    },
                    surface: "telegram",
                  }),
                  description: {
                    raw: [
                      "## Captured idea",
                      "",
                      "Bounded read path",
                      "",
                      "## Discussion excerpt or source context",
                      "",
                      "- source surface: telegram",
                      "- source ref: `{\"surface\":\"telegram\"}`",
                      "- operator id: 1338752889",
                      "- operator handle: @mfshaf7",
                      "",
                      "## Triage summary",
                      "",
                      "_Pending triage._",
                      "",
                      "## Operator decision notes",
                      "",
                      "_Pending operator decision._",
                    ].join("\n"),
                  },
                  id: 40,
                  subject: "Bounded read path",
                  updatedAt: "2026-04-18T10:05:00Z",
                },
              ],
            },
          }),
      };
    },
  });

  const result = await client.lookupIdeaBySource({
    native_ref: {
      command: "idea",
      message_id: "985",
    },
    surface: "telegram",
  });

  assert.match(
    calls[0].url,
    /\/api\/v3\/projects\/workspace-proposals\/work_packages\?filters=/,
  );
  assert.equal(calls[0].options.method, "GET");
  assert.equal(result.ideaId, "idea-40");
  assert.equal(result.source.native_ref.message_id, "985");
});

test("triageIdea updates the canonical record and moves it into triaged", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "captured",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "_Pending triage._",
                  "",
                  "## Operator decision notes",
                  "",
                  "_Pending operator decision._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 3,
              subject: "Bounded read path",
              updatedAt: "2026-04-18T10:05:00Z",
            }),
        };
      }

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              status: {
                title: "triaged",
              },
            },
            createdAt: "2026-04-18T10:00:00Z",
            customField1: "telegram",
            customField2: JSON.stringify({
              integration_id: "default",
              native_ref: {
                command: "idea",
                message_id: "985",
              },
              surface: "telegram",
            }),
            description: {
              raw: [
                "## Captured idea",
                "",
                "Bounded read path",
                "",
                "## Discussion excerpt or source context",
                "",
                "- source surface: telegram",
                "- source ref: `{\"surface\":\"telegram\"}`",
                "- operator id: 1338752889",
                "- operator handle: @mfshaf7",
                "",
                "## Triage summary",
                "",
                "Needs a bounded broker workflow before later decision handling.",
                "",
                "## Operator decision notes",
                "",
                "_Pending operator decision._",
              ].join("\n"),
            },
            id: 41,
            lockVersion: 4,
            subject: "Bounded read path",
            updatedAt: "2026-04-19T12:00:00Z",
          }),
      };
    },
  });

  const result = await client.triageIdea({
    recordId: 41,
    summary: "Needs a bounded broker workflow before later decision handling.",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[1].options.body);
  assert.equal(patchPayload.lockVersion, 3);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/82");
  assert.match(
    patchPayload.description.raw,
    /Needs a bounded broker workflow before later decision handling\./,
  );
  assert.equal(result.ideaId, "idea-41");
  assert.equal(result.status, "triaged");
  assert.equal(
    result.triageSummary,
    "Needs a bounded broker workflow before later decision handling.",
  );
});

test("decideIdea updates the canonical record with decision notes and status", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "triaged",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "_Pending operator decision._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 4,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T12:00:00Z",
            }),
        };
      }

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              status: {
                title: "parked",
              },
            },
            createdAt: "2026-04-18T10:00:00Z",
            customField1: "telegram",
            customField2: JSON.stringify({
              integration_id: "default",
              native_ref: {
                command: "idea",
                message_id: "985",
              },
              surface: "telegram",
            }),
            description: {
              raw: [
                "## Captured idea",
                "",
                "Bounded read path",
                "",
                "## Discussion excerpt or source context",
                "",
                "- source surface: telegram",
                "- source ref: `{\"surface\":\"telegram\"}`",
                "- operator id: 1338752889",
                "- operator handle: @mfshaf7",
                "",
                "## Triage summary",
                "",
                "Needs a bounded broker workflow before later decision handling.",
                "",
                "## Operator decision notes",
                "",
                "Revisit this after the owner-assigned vocabulary lands.",
              ].join("\n"),
            },
            id: 41,
            lockVersion: 5,
            subject: "Bounded read path",
            updatedAt: "2026-04-19T12:30:00Z",
          }),
      };
    },
  });

  const result = await client.decideIdea({
    notes: "Revisit this after the owner-assigned vocabulary lands.",
    recordId: 41,
    status: "parked",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[1].options.body);
  assert.equal(patchPayload.lockVersion, 4);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/83");
  assert.match(
    patchPayload.description.raw,
    /Revisit this after the owner-assigned vocabulary lands\./,
  );
  assert.equal(result.ideaId, "idea-41");
  assert.equal(result.status, "parked");
  assert.equal(
    result.operatorDecisionNotes,
    "Revisit this after the owner-assigned vocabulary lands.",
  );
});

test("recordIdeaEvaluation updates internal metadata without changing lifecycle status", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "triaged",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs structured owner evaluation.",
                  "",
                  "## Operator decision notes",
                  "",
                  "_Pending operator decision._",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 6,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T13:00:00Z",
            }),
        };
      }

      if (options.method === "POST") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField5: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "identity" },
                        { href: "/api/v3/custom_options/2", title: "secrets" },
                        { href: "/api/v3/custom_options/3", title: "delivery" },
                        { href: "/api/v3/custom_options/4", title: "runtime" },
                        { href: "/api/v3/custom_options/5", title: "ai" },
                      ],
                    },
                  },
                  customField8: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/10", title: "low" },
                        { href: "/api/v3/custom_options/11", title: "medium" },
                        { href: "/api/v3/custom_options/12", title: "high" },
                      ],
                    },
                  },
                  customField9: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/13", title: "none" },
                        { href: "/api/v3/custom_options/14", title: "local" },
                        { href: "/api/v3/custom_options/15", title: "governed" },
                        { href: "/api/v3/custom_options/16", title: "exception" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              customField5: [
                { href: "/api/v3/custom_options/4", title: "runtime" },
                { href: "/api/v3/custom_options/5", title: "ai" },
              ],
              customField8: {
                href: "/api/v3/custom_options/11",
                title: "medium",
              },
              customField9: {
                href: "/api/v3/custom_options/14",
                title: "local",
              },
              status: {
                title: "triaged",
              },
            },
            createdAt: "2026-04-18T10:00:00Z",
            customField1: "telegram",
            customField2: JSON.stringify({
              integration_id: "default",
              native_ref: {
                command: "idea",
                message_id: "985",
              },
              surface: "telegram",
            }),
            customField3: "repo:operator-orchestration-service",
            customField4: "repo:operator-orchestration-service, repo:openclaw-telegram-enhanced",
            description: {
              raw: [
                "## Captured idea",
                "",
                "Bounded read path",
                "",
                "## Discussion excerpt or source context",
                "",
                "- source surface: telegram",
                "- source ref: `{\"surface\":\"telegram\"}`",
                "- operator id: 1338752889",
                "- operator handle: @mfshaf7",
                "",
                "## Triage summary",
                "",
                "Needs structured owner evaluation.",
                "",
                "## Operator decision notes",
                "",
                "_Pending operator decision._",
                "",
                "## Internal evaluation",
                "",
                "Broker owns the canonical workflow contract and Telegram remains a thin adapter.",
              ].join("\n"),
            },
            id: 41,
            lockVersion: 7,
            subject: "Bounded read path",
            updatedAt: "2026-04-19T13:05:00Z",
          }),
      };
    },
  });

  const result = await client.recordIdeaEvaluation({
    evaluation: {
      affectedScope: [
        "repo:operator-orchestration-service",
        "repo:openclaw-telegram-enhanced",
      ],
      aiAssistLane: "local",
      confidence: "medium",
      notes: "Broker owns the canonical workflow contract and Telegram remains a thin adapter.",
      suspectedOwner: "repo:operator-orchestration-service",
      trustBoundaryAreas: ["runtime", "ai"],
    },
    recordId: 41,
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "POST");
  assert.equal(calls[2].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.lockVersion, 6);
  assert.equal(
    patchPayload.customField3,
    "repo:operator-orchestration-service",
  );
  assert.equal(
    patchPayload.customField4,
    "repo:operator-orchestration-service, repo:openclaw-telegram-enhanced",
  );
  assert.deepEqual(patchPayload._links.customField5, [
    { href: "/api/v3/custom_options/4", title: "runtime" },
    { href: "/api/v3/custom_options/5", title: "ai" },
  ]);
  assert.deepEqual(patchPayload._links.customField8, {
    href: "/api/v3/custom_options/11",
    title: "medium",
  });
  assert.deepEqual(patchPayload._links.customField9, {
    href: "/api/v3/custom_options/14",
    title: "local",
  });
  assert.match(
    patchPayload.description.raw,
    /Broker owns the canonical workflow contract and Telegram remains a thin adapter\./,
  );
  assert.equal(result.status, "triaged");
  assert.equal(
    result.evaluation.suspectedOwner,
    "repo:operator-orchestration-service",
  );
});

test("consumeAcceptedIdea creates a delivery record and backfills the source backlink", async () => {
  const calls = [];
  const currentRecord = {
    body: "Need a bounded broker-owned help surface.",
    deliveryRef: null,
    evaluation: {
      affectedScope: [
        "repo:operator-orchestration-service",
        "repo:openclaw-telegram-enhanced",
      ],
      aiAssistLane: "local",
      confidence: "medium",
      notes: "Broker owns the workflow contract and Telegram remains a thin adapter.",
      suspectedOwner: "repo:operator-orchestration-service",
      trustBoundaryAreas: ["runtime", "ai"],
    },
    ideaId: "idea-41",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    operatorDecisionNotes: "Ready to move this into tracked delivery.",
    recordRef: "openproject://work_packages/41",
    source: {
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "985",
      },
      surface: "telegram",
    },
    status: "accepted",
    title: "Bounded read path",
    triageSummary: "Needs a bounded broker workflow before later decision handling.",
    updatedAt: "2026-04-19T14:00:00Z",
  };

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _embedded: { elements: [] } }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/30",
                          title: "Initiating",
                        },
                      ],
                    },
                    name: "PM² Phase",
                  },
                  customField31: {
                    fieldFormat: "string",
                    name: "Owner Repo",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                customField13: {
                  href: "/api/v3/custom_options/30",
                  title: "Initiating",
                },
                status: {
                  title: "new",
                },
              },
              createdAt: "2026-04-19T14:05:00Z",
              customField12: "idea-41",
              customField14: "PI-2026-02",
              customField31: "operator-orchestration-service",
              id: 77,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:05:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "Broker owns the canonical workflow contract and Telegram remains a thin adapter.",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 9,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:06:00Z",
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "Broker owns the canonical workflow contract and Telegram remains a thin adapter.",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 10,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:06:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.consumeAcceptedIdea({
    currentRecord,
    ownerRepo: "operator-orchestration-service",
    recordId: 41,
    targetPi: "PI-2026-02",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.match(
    calls[0].url,
    /\/api\/v3\/projects\/workspace-delivery-art\/work_packages\?filters=/,
  );
  assert.equal(calls[1].options.method, "POST");
  assert.equal(
    calls[1].url,
    "http://example.test/api/v3/projects/workspace-delivery-art/work_packages/form",
  );
  assert.equal(calls[2].options.method, "POST");
  const createPayload = JSON.parse(calls[2].options.body);
  assert.equal(createPayload._links.type.href, "/api/v3/types/51");
  assert.equal(createPayload._links.status.href, "/api/v3/statuses/88");
  assert.deepEqual(createPayload._links.customField13, {
    href: "/api/v3/custom_options/30",
    title: "Initiating",
  });
  assert.equal(createPayload.customField12, "idea-41");
  assert.equal(createPayload.customField14, "PI-2026-02");
  assert.equal(createPayload.customField31, "operator-orchestration-service");
  assert.match(createPayload.description.raw, /## Accepted proposal/);
  assert.equal(calls[3].options.method, "GET");
  assert.equal(calls[4].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[4].options.body);
  assert.equal(patchPayload.lockVersion, 9);
  assert.equal(patchPayload.customField11, "openproject://work_packages/77");
  assert.equal(result.deliveryCreated, true);
  assert.equal(result.deliveryRecord.recordRef, "openproject://work_packages/77");
  assert.equal(result.deliveryRecord.ownerRepo, "operator-orchestration-service");
  assert.equal(result.deliveryRecord.pm2Phase, "Initiating");
  assert.equal(result.sourceRecord.deliveryRef, "openproject://work_packages/77");
  assert.equal(result.sourceUpdated, true);
});

test("consumeAcceptedIdea reuses linked delivery refs with current delivery metadata", async () => {
  const calls = [];
  const currentRecord = {
    deliveryRef: "openproject://work_packages/77",
    ideaId: "idea-41",
    recordRef: "openproject://work_packages/41",
    status: "accepted",
    updatedAt: "2026-04-19T14:00:00Z",
  };

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/77") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField13: {
                  href: "/api/v3/custom_options/30",
                  title: "Initiating",
                },
                status: {
                  title: "new",
                },
              },
              customField12: "idea-41",
              customField14: "PI-2026-03",
              customField31: "operator-orchestration-service",
              id: 77,
              lockVersion: 3,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:05:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/77/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField31: {
                    fieldFormat: "string",
                    name: "Owner Repo",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.consumeAcceptedIdea({
    currentRecord,
    recordId: 41,
  });

  assert.equal(calls.length, 2);
  assert.equal(result.deliveryCreated, false);
  assert.equal(result.sourceUpdated, false);
  assert.equal(result.deliveryRecord.recordRef, "openproject://work_packages/77");
  assert.equal(result.deliveryRecord.ownerRepo, "operator-orchestration-service");
  assert.equal(result.deliveryRecord.targetPi, "PI-2026-03");

  const replay = await client.consumeAcceptedIdea({ currentRecord, recordId: 41 });
  assert.equal(replay.deliveryCreated, false);
  assert.equal(replay.sourceUpdated, false);
  assert.equal(replay.deliveryRecord.recordRef, result.deliveryRecord.recordRef);
  assert.deepEqual(
    calls.map(({ options, url }) => [options.method, new URL(url).pathname]),
    [
      ["GET", "/api/v3/work_packages/77"],
      ["POST", "/api/v3/work_packages/77/form"],
      ["GET", "/api/v3/work_packages/77"],
      ["POST", "/api/v3/work_packages/77/form"],
    ],
    "Retrying Intake for a linked Epic must only read it and inspect its form",
  );
});

test("consumeAcceptedIdea recovers when the source backlink patch commits before the response socket drops", async () => {
  const calls = [];
  const currentRecord = {
    body: "Need a bounded broker-owned help surface.",
    deliveryRef: null,
    evaluation: {
      affectedScope: [],
      aiAssistLane: null,
      confidence: null,
      notes: null,
      suspectedOwner: null,
      trustBoundaryAreas: [],
    },
    ideaId: "idea-41",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    operatorDecisionNotes: "Ready to move this into tracked delivery.",
    recordRef: "openproject://work_packages/41",
    source: {
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "985",
      },
      surface: "telegram",
    },
    status: "accepted",
    title: "Bounded read path",
    triageSummary: "Needs a bounded broker workflow before later decision handling.",
    updatedAt: "2026-04-19T14:00:00Z",
  };

  let deliveryRefApplied = false;

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      customField13: {
                        href: "/api/v3/custom_options/30",
                        title: "Initiating",
                      },
                      status: {
                        title: "new",
                      },
                    },
                    createdAt: "2026-04-19T14:05:00Z",
                    customField12: "idea-41",
                    customField14: "PI-2026-02",
                    id: 77,
                    subject: "Bounded read path",
                    updatedAt: "2026-04-19T14:05:00Z",
                  },
                ],
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: deliveryRefApplied
                ? "openproject://work_packages/77"
                : null,
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: deliveryRefApplied ? 10 : 9,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:06:00Z",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/77") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField13: {
                  href: "/api/v3/custom_options/30",
                  title: "Initiating",
                },
                status: {
                  title: "new",
                },
              },
              createdAt: "2026-04-19T14:05:00Z",
              customField12: "idea-41",
              customField14: "PI-2026-02",
              customField31: "operator-orchestration-service",
              id: 77,
              lockVersion: 3,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:05:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/77/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField31: {
                    fieldFormat: "string",
                    name: "Owner Repo",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        deliveryRefApplied = true;
        throw new Error("socket hang up");
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.consumeAcceptedIdea({
    currentRecord,
    recordId: 41,
    targetPi: "PI-2026-02",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.match(
    calls[0].url,
    /\/api\/v3\/projects\/workspace-delivery-art\/work_packages\?filters=/,
  );
  assert.equal(calls[1].options.method, "GET");
  assert.equal(calls[2].options.method, "POST");
  assert.equal(calls[3].options.method, "GET");
  assert.equal(calls[4].options.method, "PATCH");
  assert.equal(calls[5].options.method, "GET");
  const patchPayload = JSON.parse(calls[4].options.body);
  assert.equal(patchPayload.lockVersion, 9);
  assert.equal(patchPayload.customField11, "openproject://work_packages/77");
  assert.equal(result.deliveryCreated, false);
  assert.equal(result.deliveryRecord.recordRef, "openproject://work_packages/77");
  assert.equal(result.deliveryRecord.ownerRepo, "operator-orchestration-service");
  assert.equal(result.sourceRecord.deliveryRef, "openproject://work_packages/77");
  assert.equal(result.sourceUpdated, true);
});

test("consumeAcceptedIdea retries the delivery lookup after a recoverable network error", async () => {
  const calls = [];
  const currentRecord = {
    body: "Need a bounded broker-owned help surface.",
    deliveryRef: null,
    evaluation: {
      affectedScope: [],
      aiAssistLane: null,
      confidence: null,
      notes: null,
      suspectedOwner: null,
      trustBoundaryAreas: [],
    },
    ideaId: "idea-41",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    operatorDecisionNotes: "Ready to move this into tracked delivery.",
    recordRef: "openproject://work_packages/41",
    source: {
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "985",
      },
      surface: "telegram",
    },
    status: "accepted",
    title: "Bounded read path",
    triageSummary: "Needs a bounded broker workflow before later decision handling.",
    updatedAt: "2026-04-19T14:00:00Z",
  };

  let lookupAttempts = 0;

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        lookupAttempts += 1;
        if (lookupAttempts === 1) {
          throw new Error("socket hang up");
        }

        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _embedded: { elements: [] } }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/30",
                          title: "Initiating",
                        },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                customField13: {
                  href: "/api/v3/custom_options/30",
                  title: "Initiating",
                },
                status: {
                  title: "new",
                },
              },
              createdAt: "2026-04-19T14:05:00Z",
              customField12: "idea-41",
              customField14: "PI-2026-02",
              id: 77,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:05:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 10,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:06:00Z",
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/41"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 11,
              subject: "Bounded read path",
              updatedAt: "2026-04-19T14:06:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.consumeAcceptedIdea({
    currentRecord,
    recordId: 41,
    targetPi: "PI-2026-02",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "GET");
  assert.equal(calls[2].options.method, "POST");
  assert.equal(calls[3].options.method, "POST");
  assert.equal(calls[4].options.method, "GET");
  assert.equal(calls[5].options.method, "PATCH");
  assert.equal(result.deliveryCreated, true);
  assert.equal(result.deliveryRecord.recordRef, "openproject://work_packages/77");
  assert.equal(result.sourceRecord.deliveryRef, "openproject://work_packages/77");
  assert.equal(result.sourceUpdated, true);
});

test("closeAcceptedIdeaDelivery marks the source idea implemented when delivery is done", async () => {
  const calls = [];
  const currentRecord = {
    body: "Need a bounded broker-owned help surface.",
    deliveryCloseoutNotes: null,
    deliveryRef: "openproject://work_packages/77",
    evaluation: {
      affectedScope: [],
      aiAssistLane: null,
      confidence: null,
      notes: null,
      suspectedOwner: null,
      trustBoundaryAreas: [],
    },
    ideaId: "idea-41",
    operator: {
      handle: "mfshaf7",
      id: "1338752889",
    },
    operatorDecisionNotes: "Ready to move this into tracked delivery.",
    recordRef: "openproject://work_packages/41",
    source: {
      integration_id: "default",
      native_ref: {
        command: "idea",
        message_id: "985",
      },
      surface: "telegram",
    },
    status: "accepted",
    title: "Bounded read path",
    triageSummary: "Needs a bounded broker workflow before later decision handling.",
    updatedAt: "2026-04-19T14:00:00Z",
  };

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/77") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField12: {
                  title: "idea-41",
                },
                status: {
                  title: "done",
                },
              },
              createdAt: "2026-04-21T08:55:00Z",
              customField12: "idea-41",
              id: 77,
              subject: "Bounded read path",
              updatedAt: "2026-04-21T09:00:00Z",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/41") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "accepted",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 9,
              subject: "Bounded read path",
              updatedAt: "2026-04-21T08:58:00Z",
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/41") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: {
                  title: "implemented",
                },
              },
              createdAt: "2026-04-18T10:00:00Z",
              customField1: "telegram",
              customField2: JSON.stringify({
                integration_id: "default",
                native_ref: {
                  command: "idea",
                  message_id: "985",
                },
                surface: "telegram",
              }),
              customField11: "openproject://work_packages/77",
              description: {
                raw: [
                  "## Captured idea",
                  "",
                  "Bounded read path",
                  "",
                  "## Discussion excerpt or source context",
                  "",
                  "- source surface: telegram",
                  "- source ref: `{\"surface\":\"telegram\"}`",
                  "- operator id: 1338752889",
                  "- operator handle: @mfshaf7",
                  "",
                  "## Triage summary",
                  "",
                  "Needs a bounded broker workflow before later decision handling.",
                  "",
                  "## Operator decision notes",
                  "",
                  "Ready to move this into tracked delivery.",
                  "",
                  "## Delivery closeout",
                  "",
                  "Delivered through the first bounded execution slice.",
                  "",
                  "## Internal evaluation",
                  "",
                  "_No internal evaluation recorded._",
                ].join("\n"),
              },
              id: 41,
              lockVersion: 10,
              subject: "Bounded read path",
              updatedAt: "2026-04-21T09:00:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.closeAcceptedIdeaDelivery({
    closeoutNotes: "Delivered through the first bounded execution slice.",
    currentRecord,
    recordId: 41,
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].url, "http://example.test/api/v3/work_packages/41");
  assert.equal(calls[1].options.method, "GET");
  assert.equal(calls[1].url, "http://example.test/api/v3/work_packages/77");
  assert.equal(calls[2].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.lockVersion, 9);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/86");
  assert.match(
    patchPayload.description.raw,
    /## Delivery closeout\n\nDelivered through the first bounded execution slice\./,
  );
  assert.equal(result.deliveryRecord.recordRef, "openproject://work_packages/77");
  assert.equal(result.replayed, false);
  assert.equal(result.sourceRecord.status, "implemented");
  assert.equal(
    result.sourceRecord.deliveryCloseoutNotes,
    "Delivered through the first bounded execution slice.",
  );
});

test("closeAcceptedIdeaDelivery replays implemented source without another patch", async () => {
  const calls = [];
  const currentRecord = {
    deliveryCloseoutNotes: "Already reconciled.",
    deliveryRef: "openproject://work_packages/77",
    ideaId: "idea-41",
    recordRef: "openproject://work_packages/41",
    status: "implemented",
  };
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);
      if (parsedUrl.pathname === "/api/v3/work_packages/41") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "implemented" },
              },
              customField1: "governance-operations-console",
              customField2:
                'source-v1:{"surface":"governance-operations-console"}',
              customField11: "openproject://work_packages/77",
              description: {
                raw: "## Delivery closeout\n\nAlready reconciled.",
              },
              id: 41,
              lockVersion: 10,
              subject: "Bounded read path",
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              customField12: { title: "idea-41" },
              status: { title: "done" },
            },
            customField12: "idea-41",
            id: 77,
            subject: "Bounded read path",
          }),
      };
    },
  });

  const result = await client.closeAcceptedIdeaDelivery({
    closeoutNotes: "A different replay note must not rewrite source truth.",
    currentRecord,
    recordId: 41,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "GET");
  assert.equal(result.replayed, true);
  assert.equal(result.sourceRecord.deliveryCloseoutNotes, "Already reconciled.");
});

test("closeAcceptedIdeaDelivery rejects a concurrent source status change before mutation", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            _links: {
              status: { title: "rejected" },
            },
            customField1: "governance-operations-console",
            customField2:
              'source-v1:{"surface":"governance-operations-console"}',
            customField11: "openproject://work_packages/77",
            id: 41,
            lockVersion: 10,
            subject: "Bounded read path",
          }),
      };
    },
  });

  await assert.rejects(
    () =>
      client.closeAcceptedIdeaDelivery({
        closeoutNotes: "Must not overwrite concurrent source truth.",
        currentRecord: {
          deliveryRef: "openproject://work_packages/77",
          ideaId: "idea-41",
          status: "accepted",
        },
        recordId: 41,
      }),
    (error) =>
      error instanceof OpenProjectError && error.details === "closeout_status_invalid",
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "GET");
});

test("getDeliveryExecutionSummary returns bounded read-only initiative dependency state", async () => {
  const calls = [];
  let narrativeSuffix="first";
  let omitNarrative=false;
  const deliveryTypeAllowedValues = [
    "Feature",
    "Enabler",
    "Milestone",
    "PI Objective",
    "Risk",
    "User story",
    "Task",
  ].map((title, index) => ({
    href: `/api/v3/types/${index + 1}`,
    title,
  }));
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const filters = JSON.parse(parsedUrl.searchParams.get("filters") ?? "[]");
        const filterName = Object.keys(filters[0] ?? {})[0];
        assert.ok(["ancestor", "id"].includes(filterName));
        const root = {
          _links: {
            status: { title: "in-progress" },
            type: { title: "Epic" },
          },
          customField14: "PI-2026-02",
          id: 38,
          subject: "Productize governed local-agent platform",
        };
        const descendants = [
          {
            _links: {
              parent: { href: "/api/v3/work_packages/38" },
              status: { title: "in-progress" },
              type: { title: "Feature" },
            },
            customField14: "PI-2026-02",
            id: 39,
            subject: "Move delivery workflow operations into broker-owned APIs",
          },
          {
            _links: {
              assignee: { title: "admin" },
              parent: { href: "/api/v3/work_packages/39" },
              status: { title: "blocked" },
              type: { title: "Task" },
            },
            customField14: "PI-2026-02",
            customField41: "Waiting for shared approval",
            customField42: "Cannot begin source work",
            id: 40,
            subject: "Add delivery execution summary projection",
          },
          {
            _links: {
              parent: { href: "/api/v3/work_packages/39" },
              status: { title: "new" },
              type: { title: "Task" },
            },
            id: 41,
            subject: "Expose execution summary HTTP route",
          },
          {
            _links: {
              parent: { href: "/api/v3/work_packages/39" },
              status: { title: "done" },
              type: { title: "Task" },
            },
            id: 42,
            subject: "Close the first bounded execution slice",
          },
          {
            _links: {
              parent: { href: "/api/v3/work_packages/39" },
              status: { title: "retired" },
              type: { title: "Task" },
            },
            id: 43,
            subject: "Retired duplicate planning item",
          },
        ];
        const elements = filterName === "id" ? [root] : descendants;
        if(!omitNarrative)for(const item of elements)item.description={raw:`## Existing narrative\nPreserved Unicode — ${narrativeSuffix}`};
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: elements.length,
              offset: 1,
              pageSize: 100,
              total: elements.length,
              _embedded: {
                elements,
              },
            }),
          };
      }

      if (
        options.method === "GET" &&
        [
          "/api/v3/work_packages/44",
          "/api/v3/work_packages/45",
          "/api/v3/work_packages/46",
        ].includes(parsedUrl.pathname)
      ) {
        const recordId = Number(parsedUrl.pathname.split("/").at(-1));
        const external = {
          44: {
            status: "in-progress",
            subject: "Downstream initiative consuming the completed predecessor",
          },
          45: {
            status: "new",
            subject: "External predecessor still required by the initiative",
          },
          46: {
            status: "done",
            subject: "Resolved external predecessor",
          },
        }[recordId];
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: external.status },
                type: { title: "Epic" },
              },
              id: recordId,
              subject: external.subject,
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/38"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              id: 38,
              lockVersion: 1,
              subject: "Productize governed local-agent platform",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/38/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: { customField41: {fieldFormat:"string",name:"Blocker Statement"}, customField42: {fieldFormat:"string",name:"Blocker Impact"} },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        if (!formPayload?._links?.type?.href) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: deliveryTypeAllowedValues,
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: { customField41: {fieldFormat:"string",name:"Blocker Statement"}, customField42: {fieldFormat:"string",name:"Blocker Impact"} },
              },
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        const filters = JSON.parse(parsedUrl.searchParams.get("filters") ?? "[]");
        const involvedId = filters[0]?.involved?.values?.[0] ?? null;

        if (filters[0].involved.values.length > 1) {
          const ids = new Set(filters[0].involved.values.map(Number));
          const relations = [[502, 38, 44], [503, 45, 39], [504, 46, 39], [501, 41, 40]]
            .filter(([, from, to]) => ids.has(from) || ids.has(to))
            .map(([id, from, to]) => ({ id, lag: 0, relationType: "follows",
              description: { raw: "Bounded dependency test fixture." },
              _links: { from: { href: `/api/v3/work_packages/${from}` }, to: { href: `/api/v3/work_packages/${to}` } } }));
          return { ok: true, status: 200, text: async () => JSON.stringify({
            count: relations.length, offset: 1, pageSize: 100, total: relations.length,
            _embedded: { elements: relations } }) };
        }

        if (involvedId === "38") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 1,
                offset: 1,
                pageSize: 100,
                total: 1,
                _embedded: {
                  elements: [
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/38" },
                        to: { href: "/api/v3/work_packages/44" },
                      },
                      description: {
                        raw: "The downstream initiative requires this initiative.",
                      },
                      id: 502,
                      lag: 0,
                      relationType: "follows",
                    },
                  ],
                },
              }),
          };
        }

        if (involvedId === "39") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 2,
                offset: 1,
                pageSize: 100,
                total: 2,
                _embedded: {
                  elements: [
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/45" },
                        to: { href: "/api/v3/work_packages/39" },
                      },
                      description: {
                        raw: "The initiative still requires this external predecessor.",
                      },
                      id: 503,
                      lag: 0,
                      relationType: "follows",
                    },
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/46" },
                        to: { href: "/api/v3/work_packages/39" },
                      },
                      description: {
                        raw: "The initiative's other external predecessor is complete.",
                      },
                      id: 504,
                      lag: 0,
                      relationType: "follows",
                    },
                  ],
                },
              }),
          };
        }

        if (involvedId === "40") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 1,
                offset: 1,
                pageSize: 100,
                total: 1,
                _embedded: {
                  elements: [
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/41" },
                        to: { href: "/api/v3/work_packages/40" },
                      },
                      description: {
                        raw: "HTTP route depends on the summary projection landing first.",
                      },
                      id: 501,
                      lag: 0,
                      relationType: "follows",
                    },
                  ],
                },
              }),
          };
        }

        if (["41", "42", "43", "44", "45", "46"].includes(involvedId)) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 0,
                offset: 1,
                pageSize: 100,
                total: 0,
                _embedded: {
                  elements: [],
                },
              }),
          };
        }
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.getDeliveryExecutionSummary({
    includeDone: true,
    includeParked: false,
    recordId: 38,
  });

  const scopedReads = calls.filter(
    ({ url, options }) =>
      options.method === "GET" &&
      new URL(url).pathname ===
        "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  assert.equal(scopedReads.length, 2);
  assert.deepEqual(
    scopedReads
      .map(({ url }) =>
        JSON.parse(new URL(url).searchParams.get("filters") ?? "[]"),
      )
      .sort((left, right) =>
        Object.keys(left[0])[0].localeCompare(Object.keys(right[0])[0]),
      ),
    [
      [
        {
          ancestor: {
            operator: "=",
            values: ["38"],
          },
        },
      ],
      [
        {
          id: {
            operator: "=",
            values: ["38"],
          },
        },
      ],
    ],
  );
  assert.equal(result.deliveryRecordId, 38);
  assert.equal(result.deliveryRecordRef, "openproject://work_packages/38");
  assert.equal(result.executionSummary.summary.total_items, 5);
  assert.equal(result.executionSummary.execution_navigation.authority, "operator-orchestration-service");
  assert.equal(result.executionSummary.execution_navigation.workflow_phase, "execution");
  assert.equal(result.executionSummary.execution_navigation.eligibility, "check-selected-work-item");
  assert.equal(result.executionSummary.execution_tree.blocker, null);
  const childBlocker=result.executionSummary.execution_tree.children[0].children[0].blocker;
  assert.equal(childBlocker.statement,"Waiting for shared approval");
  assert.equal(childBlocker.impact,"Cannot begin source work");
  assert.equal(childBlocker.review_date,null,"Unrecorded blocker details must remain absent");
  assert.equal(result.executionSummary.summary.blocked_count, 1);
  assert.equal(result.executionSummary.summary.by_status.done, 1);
  assert.equal(result.executionSummary.summary.by_status.retired, 1);
  assert.equal(result.executionSummary.summary.dependency_count, 4);
  assert.equal(result.executionSummary.summary.cross_initiative_dependency_count, 3);
  assert.equal(result.executionSummary.summary.unresolved_dependency_count, 2);
  assert.equal(result.executionSummary.summary.retired_count, 1);
  assert.equal(result.executionSummary.execution_tree.children[0].id, 39);
  assert.deepEqual(
    result.executionSummary.execution_tree.children[0].children.map((child) => child.id),
    [40, 41, 42],
  );
  assert.ok(
    calls.some(
      ({ url, options }) =>
        options.method === "GET" &&
        new URL(url).pathname === "/api/v3/relations" &&
        JSON.parse(new URL(url).searchParams.get("filters") ?? "[]")[0]?.involved?.values?.includes("40"),
    ),
  );
  assert.equal(
    result.executionSummary.execution_tree.children[0].children[0].dependency_blocked,
    true,
  );
  assert.deepEqual(
    result.executionSummary.execution_tree.children[0].children[0].unresolved_dependency_work_package_ids,
    [41],
  );
  assert.deepEqual(
    result.executionSummary.execution_tree.children[0].unresolved_dependency_work_package_ids,
    [45],
  );
  assert.deepEqual(
    result.executionSummary.unresolved_dependency_relations.map((relation) => relation.id),
    [503, 501],
  );
  assert.equal(
    result.executionSummary.unresolved_dependency_relations.some(
      (relation) => relation.id === 502,
    ),
    false,
  );
  assert.equal(
    result.executionSummary.execution_tree.children[0].children[2].status,
    "done",
  );
  assert.equal(result.executionSummary.retired_items[0].id, 43);

  const relationReadIds = calls
    .filter(
      ({ url, options }) =>
        options.method === "GET" &&
        new URL(url).pathname === "/api/v3/relations",
    )
    .flatMap(({ url }) => {
      const filters = JSON.parse(new URL(url).searchParams.get("filters") ?? "[]");
      return filters[0]?.involved?.values ?? [];
    });
  assert.deepEqual(
    [...new Set(relationReadIds)].sort((left, right) => Number(left) - Number(right)),
    ["38", "39", "40", "41", "42", "43"],
  );
  assert.equal(calls.filter(({ url, options }) => options.method === "GET" &&
    new URL(url).pathname === "/api/v3/relations").length, 1,
    "one bounded involved-query preserves incoming, outgoing and external dependencies");

  const changeSource = await client.getDeliveryChangeSource({ recordId: 38 });
  assert.match(
    changeSource.sourceRevision,
    /^delivery-package:sha256:[a-f0-9]{64}$/,
  );
  assert.equal(changeSource.executionTree.id, 38);
  assert.equal(changeSource.executionTree.description,"## Existing narrative\nPreserved Unicode — first");
  narrativeSuffix="changed body with identical headings";
  const editedText=await client.getDeliveryChangeSource({recordId:38});
  assert.notEqual(editedText.sourceRevision,changeSource.sourceRevision);
  assert.match(editedText.executionTree.children[0].description,/changed body/);
  omitNarrative=true;
  await assert.rejects(client.getDeliveryChangeSource({recordId:38}),e=>e.details==="delivery_change_narrative_missing");
  assert.deepEqual(
    changeSource.dependencyRelations.map((relation) => relation.id),
    [501, 502, 503, 504],
  );
});

test("getDeliveryExecutionSummary paginates OpenProject project reads by page offset", async () => {
  const calls = [];
  const deliveryTypeAllowedValues = [
    "Feature",
    "Enabler",
    "Milestone",
    "PI Objective",
    "Risk",
    "User story",
    "Task",
  ].map((title, index) => ({
    href: `/api/v3/types/${index + 1}`,
    title,
  }));
  const firstPageElements = [
    {
      _links: {
        status: { title: "in-progress" },
        type: { title: "Epic" },
      },
      id: 38,
      subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
    },
    ...Array.from({ length: 99 }, (_, index) => {
      const id = 39 + index;
      return {
        _links: {
          parent: { href: "/api/v3/work_packages/38" },
          status: { title: "done" },
          type: { title: "Task" },
        },
        id,
        subject: `Older delivery item ${id}`,
      };
    }),
  ];
  const secondPageElements = Array.from({ length: 49 }, (_, index) => {
    const id = 138 + index;
    return {
      _links: {
        parent: { href: "/api/v3/work_packages/38" },
        status: { title: id === 181 ? "in-progress" : "ready" },
        type: { title: "Task" },
      },
      id,
      subject: `Later delivery item ${id}`,
    };
  });

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const offset = parsedUrl.searchParams.get("offset");
        if (offset === "1") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 100,
                offset: 1,
                pageSize: 100,
                total: 149,
                _embedded: {
                  elements: firstPageElements,
                },
              }),
          };
        }

        if (offset === "2") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 49,
                offset: 2,
                pageSize: 100,
                total: 149,
                _embedded: {
                  elements: secondPageElements,
                },
              }),
          };
        }
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/38"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              id: 38,
              lockVersion: 1,
              subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/38/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {},
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        if (!formPayload?._links?.type?.href) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: deliveryTypeAllowedValues,
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {},
              },
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
              _embedded: {
                elements: [],
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.getDeliveryExecutionSummary({
    includeDone: true,
    includeParked: true,
    recordId: 38,
  });

  const workPackageCalls = calls.filter(
    ({ url, options }) =>
      options.method === "GET" &&
      new URL(url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  assert.deepEqual(
    workPackageCalls.map(({ url }) => new URL(url).searchParams.get("offset")),
    ["1", "1", "2", "2"],
  );
  assert.deepEqual(
    [...new Set(workPackageCalls.map(({ url }) => {
      const filters = JSON.parse(new URL(url).searchParams.get("filters") ?? "[]");
      return Object.keys(filters[0] ?? {})[0];
    }))].sort(),
    ["ancestor", "id"],
  );
  assert.equal(result.executionSummary.summary.total_items, 148);
  assert.ok(
    result.executionSummary.execution_tree.children.some((child) => child.id === 175),
  );
  assert.ok(
    result.executionSummary.execution_tree.children.some((child) => child.id === 181),
  );
});

test("completeDeliveryWorkItem rejects parent completion while descendants remain open", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/181") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Dev Integration Admin" },
                responsible: { title: "Dev Integration Admin" },
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField201: "operator-orchestration-service",
              customField202: "Workflow Integration",
              customField203: "PI-2026-02 / active broker tranche",
              customField204: "All broker execution-plane child tasks are completed and evidenced.",
              customField205: "Broker routes and evidence standards are ready for execution.",
              customField206: "All child work is done or retired, evidence is attached, and validation passed.",
              customField207: "Enabler",
              description: {
                raw: [
                  "## What This Enables",
                  "",
                  "Completes broker ownership of the ART execution plane.",
                  "",
                  "## Benefit Hypothesis",
                  "",
                  "A fully broker-owned execution plane removes direct wrapper drift.",
                  "",
                  "## Scope Boundaries",
                  "",
                  "Admin-only OpenProject controls remain outside the execution plane.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Child work must be terminal before the parent can close.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                  "",
                  "## Operator work notes",
                  "",
                  "- Parent closeout evidence remains pending.",
                ].join("\n"),
              },
              id: 181,
              lockVersion: 3,
              subject: "Enabler: Complete broker ownership of the OpenProject ART execution plane",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/181/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                        { href: "/api/v3/statuses/9", title: "done" },
                      ],
                    },
                  },
                  customField201: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField202: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField203: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField204: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField205: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField206: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                  customField207: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 3,
              offset: 1,
              pageSize: 100,
              total: 3,
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 181,
                    subject: "Enabler: Complete broker ownership of the OpenProject ART execution plane",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/181" },
                      status: { title: "ready" },
                      type: { title: "Task" },
                    },
                    id: 182,
                    subject: "Fix broker-backed ART mutation gaps and switch update and batch operator surfaces",
                  },
                ],
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    async () =>
      client.completeDeliveryWorkItem({
        changedSurfaces: "- `src/openproject-client.js`: implements the broker closeout behavior.",
        completionSummary: "Completed the broker-only execution-plane cutover.",
        recordId: 181,
        testResultEvidence: "- PASS: Broker routes responded with the expected execution state.",
        validationEvidence: "- PASS: `node --test test/http.test.js test/delivery-service.test.js`",
      }),
    (error) => {
      assert.equal(error.name, "OpenProjectError");
      assert.equal(error.statusCode, 422);
      assert.equal(error.details, "completion_open_descendants");
      assert.match(error.message, /#182 \(ready\)/);
      return true;
    },
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/181",
    ),
    false,
  );
});

test("completeDeliveryWorkItem preserves Validation Evidence when it is the last section", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/184"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                parent: { href: "/api/v3/work_packages/181" },
                responsible: { title: "admin" },
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Operator Orchestration Service",
              customField32: "PI-2026-02 / Iteration 1",
              customField33: {
                format: "markdown",
                raw: "- Completion stays on the broker route.",
              },
              customField34: {
                format: "markdown",
                raw: "- Closeout workflow tranche is active.",
              },
              customField35: {
                format: "markdown",
                raw: "- Evidence is recorded before completion.",
              },
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Add broker-owned completion, review, and closeout-readiness workflows.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Closeout needs one governed workflow seam.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Live devint broker proof and validation output exist before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: operator-orchestration-service",
                  "- Parent item: #999 stale parent",
                  "- Delivery team: Operator Orchestration Service",
                  "- Iteration: PI-2026-02 / Iteration 1",
                ].join("\n"),
              },
              id: 184,
              lockVersion: 4,
              percentageDone: 40,
              remainingTime: "PT3H",
              subject: "Add broker-owned completion, review, and closeout-readiness workflows",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/184/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/91",
                          title: "done",
                        },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 2,
              offset: 1,
              pageSize: 100,
              total: 2,
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/181" },
                      status: { title: "in-progress" },
                      type: { title: "Task" },
                    },
                    id: 184,
                    subject: "Add broker-owned completion, review, and closeout-readiness workflows",
                  },
                ],
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/184"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/181" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              description: {
                raw: JSON.parse(options.body).description.raw,
              },
              id: 184,
              percentageDone: 100,
              remainingTime: "PT0S",
              subject: "Add broker-owned completion, review, and closeout-readiness workflows",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.completeDeliveryWorkItem({
    changedSurfaces: "- `operator-orchestration-service/src/openproject-client.js`: keeps validation evidence in the final section.",
    completionSummary:
      "Completed the broker closeout workflow family and preserved the final validation section in the attestation record.",
    recordId: 184,
    testResultEvidence:
      "- PASS: Live broker closeout-readiness read returned the active descendant count.",
    validationEvidence:
      "- PASS: node --test test/openproject-client.test.js test/delivery-service.test.js test/http.test.js",
  });

  assert.equal(result.workPackage.status, "done");
  assert.equal(result.completionEvidenceState.present, true);
  assert.equal(result.completionEvidenceState.formattingValid, true);
  assert.equal(
    result.completionEvidenceState.sections["Validation Evidence"],
    true,
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/184",
    ),
    true,
  );
  const patchCall = calls.find(
    ({ url, options }) =>
      options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/184",
  );
  const formIndex = calls.findIndex(
    ({ url, options }) =>
      options.method === "POST" &&
      new URL(url).pathname === "/api/v3/work_packages/184/form",
  );
  const patchIndex = calls.indexOf(patchCall);
  assert.ok(formIndex >= 0 && formIndex < patchIndex);
  assert.equal(
    JSON.parse(patchCall.options.body)._links.version.href,
    "/api/v3/versions/pi-2026-02",
  );
  assert.match(
    JSON.parse(patchCall.options.body).description.raw,
    /- Parent item: #181/,
  );
  assert.doesNotMatch(
    JSON.parse(patchCall.options.body).description.raw,
    /#999 stale parent/,
  );
});

test("completeDeliveryWorkItem keeps broker completion notes inside the operator note section", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/184"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                parent: { href: "/api/v3/work_packages/181" },
                responsible: { title: "admin" },
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Operator Orchestration Service",
              customField32: "PI-2026-02 / Iteration 1",
              customField33: {
                format: "markdown",
                raw: "- Completion stays on the broker route.",
              },
              customField34: {
                format: "markdown",
                raw: "- Closeout workflow tranche is active.",
              },
              customField35: {
                format: "markdown",
                raw: "- Evidence is recorded before completion.",
              },
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Add broker-owned completion, review, and closeout-readiness workflows.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Closeout needs one governed workflow seam.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Live devint broker proof and validation output exist before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: operator-orchestration-service",
                  "- Parent item: #181",
                  "- Delivery team: Operator Orchestration Service",
                  "- Iteration: PI-2026-02 / Iteration 1",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-24T00:00:00.000Z accepted-idea-delivery-smoke: Filling the execution contract before ART closeout.",
                ].join("\n"),
              },
              id: 184,
              lockVersion: 4,
              percentageDone: 40,
              remainingTime: "PT3H",
              subject: "Add broker-owned completion, review, and closeout-readiness workflows",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/184/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/91",
                          title: "done",
                        },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 2,
              offset: 1,
              pageSize: 100,
              total: 2,
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/181" },
                      status: { title: "in-progress" },
                      type: { title: "Task" },
                    },
                    id: 184,
                    subject: "Add broker-owned completion, review, and closeout-readiness workflows",
                  },
                ],
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/184"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/181" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              description: {
                raw: JSON.parse(options.body).description.raw,
              },
              id: 184,
              percentageDone: 100,
              remainingTime: "PT0S",
              subject: "Add broker-owned completion, review, and closeout-readiness workflows",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.completeDeliveryWorkItem({
    changedSurfaces: "- `operator-orchestration-service/src/openproject-client.js`: keeps completion notes inside operator work notes.",
    completionNote:
      "Local-only completion on branch `codex/art-completion-note-preflight-guard` at commit `1234567`.",
    completionSummary:
      "Completed the broker closeout workflow family and preserved the final validation section in the attestation record.",
    recordId: 184,
    testResultEvidence:
      "- PASS: Live broker closeout-readiness read returned the active descendant count.",
    validationEvidence:
      "- PASS: node --test test/openproject-client.test.js test/delivery-service.test.js test/http.test.js",
  });

  assert.equal(result.workPackage.status, "done");
  assert.equal(result.completionEvidenceState.formattingValid, true);

  const patchCall = calls.find(
    ({ url, options }) =>
      options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/184",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  const sections = readMarkdownSections(patchPayload.description.raw);
  assert.match(
    sections.get("Operator work notes"),
    /Local-only completion on branch `codex\/art-completion-note-preflight-guard`/,
  );
  assert.equal(
    sections.get("Validation Evidence"),
    "- PASS: node --test test/openproject-client.test.js test/delivery-service.test.js test/http.test.js",
  );
});

test("listDeliveryProjectAssignablePrincipals reads the live assignable-principal list", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: 4,
              identifier: "workspace-delivery-art",
              name: "Workspace Delivery ART",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/workspaces/4/available_assignees"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      self: { href: "/api/v3/users/5" },
                    },
                    _type: "User",
                    id: 5,
                    login: "operator-orchestration-service",
                    name: "Operator Orchestration-Service",
                  },
                  {
                    _links: {
                      self: { href: "/api/v3/users/6" },
                    },
                    _type: "User",
                    id: 6,
                    login: "platform-engineering",
                    name: "Platform Engineering",
                  },
                ],
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.listDeliveryProjectAssignablePrincipals();

  assert.deepEqual(result.project, {
    id: 4,
    identifier: "workspace-delivery-art",
    name: "Workspace Delivery ART",
    recordRef: "openproject://projects/workspace-delivery-art",
  });
  assert.deepEqual(result.principals, [
    {
      href: "/api/v3/users/5",
      id: 5,
      login: "operator-orchestration-service",
      name: "Operator Orchestration-Service",
      type: "User",
    },
    {
      href: "/api/v3/users/6",
      id: 6,
      login: "platform-engineering",
      name: "Platform Engineering",
      type: "User",
    },
  ]);
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).pathname),
    [
      "/api/v3/projects/workspace-delivery-art",
      "/api/v3/workspaces/4/available_assignees",
    ],
  );
});

test("completeDeliveryWorkItem rejects weak done-state narrative before patching OpenProject", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/184"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                parent: { href: "/api/v3/work_packages/181" },
                responsible: { title: "admin" },
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Operator Orchestration Service",
              customField32: "PI-2026-02 / Iteration 1",
              customField33: {
                format: "markdown",
                raw: "- Completion stays on the broker route.",
              },
              customField34: {
                format: "markdown",
                raw: "- Closeout workflow tranche is active.",
              },
              customField35: {
                format: "markdown",
                raw: "- Evidence is recorded before completion.",
              },
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Add broker-owned completion, review, and closeout-readiness workflows.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Closeout needs one governed workflow seam.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Live devint broker proof and validation output exist before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: operator-orchestration-service",
                  "Parent item: #999 malformed non-bullet context",
                ].join("\n"),
              },
              id: 184,
              lockVersion: 4,
              percentageDone: 40,
              remainingTime: "PT3H",
              subject: "Add broker-owned completion, review, and closeout-readiness workflows",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/184/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/91",
                          title: "done",
                        },
                      ],
                    },
                  },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 2,
              offset: 1,
              pageSize: 100,
              total: 2,
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Establish the governed enterprise AI agent control plane and runtime foundation",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/181" },
                      status: { title: "in-progress" },
                      type: { title: "Task" },
                    },
                    id: 184,
                    subject: "Add broker-owned completion, review, and closeout-readiness workflows",
                  },
                ],
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.completeDeliveryWorkItem({
        changedSurfaces: "- `operator-orchestration-service/src/openproject-client.js`: validates done-state narrative before patching OpenProject.",
        completionSummary:
          "Attempted to complete the broker closeout workflow family with weak done-state narrative context.",
        recordId: 184,
        testResultEvidence:
          "- PASS: Live broker closeout-readiness read returned the active descendant count.",
        validationEvidence:
          "- PASS: node --test test/openproject-client.test.js test/delivery-service.test.js test/http.test.js",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "done_narrative_invalid" &&
      /Execution Context: line must be a flat bullet: Parent item: #999 malformed non-bullet context/.test(
        error.message,
      ),
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/184",
    ),
    false,
  );
});

test("createDeliveryWorkItem uses the OpenProject form schema to create a ready child work item", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/61"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                priority: { href: "/api/v3/priorities/8", title: "Normal" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-02",
              id: 61,
              subject: "Brokerize core delivery control commands behind internal APIs",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        const requestedTypeHref = formPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          {
                            href: "/api/v3/types/7",
                            title: "User story",
                          },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: {
                      href: "/api/v3/statuses/1",
                      title: "new",
                    },
                  },
                },
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          login: "admin",
                          title: "Dev Integration Admin",
                        },
                      ],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          login: "admin",
                          title: "Dev Integration Admin",
                        },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/1",
                          title: "new",
                        },
                        {
                          href: "/api/v3/statuses/22",
                          title: "ready",
                        },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    required: false,
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/3601",
                          title: "Business",
                        },
                        {
                          href: "/api/v3/custom_options/3602",
                          title: "Enabler",
                        },
                        {
                          href: "/api/v3/custom_options/3603",
                          title: "Improvement",
                        },
                      ],
                    },
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [],
              },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Dev Integration Admin" },
                responsible: { title: "Dev Integration Admin" },
                priority: { href: "/api/v3/priorities/8", title: "Normal" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / Iteration 2",
              customField36: "Enabler",
              customField33: {
                format: "markdown",
                raw: "- Operator can create one child task through the broker.",
              },
              customField34: {
                format: "markdown",
                raw: "- Parent feature and PI are already active.",
              },
              customField35: {
                format: "markdown",
                raw: "- Live devint proof recorded.",
              },
              description: {
                raw: [
                  "## What This Enables",
                  "",
                  "Create the work item through the broker.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Need a ready child task for the active broker slice.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Live devint proof recorded.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                ].join("\n"),
              },
              dueDate: "2026-04-25",
              estimatedTime: "PT8H",
              id: 69,
              lockVersion: 1,
              percentageDone: 0,
              remainingTime: "PT8H",
              startDate: "2026-04-21",
              subject: "Enabler: Brokerize delivery work-item move",
              updatedAt: "2026-04-21T10:00:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/69"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Dev Integration Admin" },
                responsible: { title: "Dev Integration Admin" },
                priority: { href: "/api/v3/priorities/8", title: "Normal" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField36: "Enabler",
              id: 69,
              lockVersion: 1,
              subject: "Enabler: Brokerize delivery work-item move",
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/69"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Dev Integration Admin" },
                parent: { href: "/api/v3/work_packages/61" },
                priority: { href: "/api/v3/priorities/8", title: "Normal" },
                responsible: { title: "Dev Integration Admin" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / Iteration 2",
              customField36: "Enabler",
              customField33: {
                format: "markdown",
                raw: "- Operator can create one child task through the broker.",
              },
              customField34: {
                format: "markdown",
                raw: "- Parent feature and PI are already active.",
              },
              customField35: {
                format: "markdown",
                raw: "- Live devint proof recorded.",
              },
              description: {
                raw: [
                  "## What This Enables",
                  "",
                  "Create the work item through the broker.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Need a ready child task for the active broker slice.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Live devint proof recorded.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                ].join("\n"),
              },
              dueDate: "2026-04-25",
              estimatedTime: "PT8H",
              id: 69,
              percentageDone: 0,
              remainingTime: "PT8H",
              startDate: "2026-04-21",
              subject: "Enabler: Brokerize delivery work-item move",
              updatedAt: "2026-04-21T10:00:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.createDeliveryWorkItem({
    acceptanceCriteria: "- Operator can create one child task through the broker.",
    assigneeLogin: "admin",
    definitionOfDone: "- Live devint proof recorded.",
    definitionOfReady: "- Parent feature and PI are already active.",
    deliveryTeam: "Workflow Integration",
    description: [
      "## What This Enables",
      "",
      "Create the work item through the broker.",
      "",
      "## Why This Matters Now",
      "",
      "Need a ready child task for the active broker slice.",
      "",
      "## Evidence Expectation",
      "",
      "Live devint proof recorded.",
      "",
      "## Execution Context",
      "",
      "- Owner repo: `operator-orchestration-service`",
    ].join("\n"),
    dueDate: "2026-04-25",
    estimatedWork: "8",
    executionClassification: "Enabler",
    iteration: "PI-2026-02 / Iteration 2",
    ownerRepo: "operator-orchestration-service",
    parentRecordId: 61,
    percentComplete: 0,
    remainingWork: "8",
    responsibleLogin: "admin",
    startDate: "2026-04-21",
    status: "ready",
    subject: "Brokerize delivery work-item move",
    type: "User story",
  });

  const createPayload = JSON.parse(calls[4].options.body);
  assert.equal(createPayload._links.parent, undefined);
  assert.equal(createPayload._links.type.href, "/api/v3/types/7");
  assert.equal(createPayload._links.priority.href, "/api/v3/priorities/8");
  assert.equal(createPayload._links.status.href, "/api/v3/statuses/22");
  assert.equal(createPayload._links.assignee.href, "/api/v3/users/1");
  assert.equal(createPayload._links.responsible.href, "/api/v3/users/1");
  assert.equal(createPayload._links.version.href, "/api/v3/versions/pi-2026-02");
  assert.equal(createPayload.customField14, "PI-2026-02");
  assert.equal(createPayload.customField30, "operator-orchestration-service");
  assert.equal(createPayload.customField31, "Workflow Integration");
  assert.equal(createPayload.customField32, "PI-2026-02 / Iteration 2");
  assert.equal(createPayload.customField36.title, "Enabler");
  assert.equal(createPayload.customField33.format, "markdown");
  assert.equal(
    createPayload.customField33.raw,
    "- Operator can create one child task through the broker.",
  );
  assert.equal(createPayload.customField34.format, "markdown");
  assert.equal(
    createPayload.customField34.raw,
    "- Parent feature and PI are already active.",
  );
  assert.equal(createPayload.customField35.format, "markdown");
  assert.equal(createPayload.customField35.raw, "- Live devint proof recorded.");
  assert.equal(createPayload.estimatedTime, "PT8H");
  assert.equal(createPayload.remainingTime, "PT8H");
  const patchPayload = JSON.parse(calls[6].options.body);
  assert.equal(patchPayload._links.parent.href, "/api/v3/work_packages/61");
  assert.equal(result.workItemRecordRef, "openproject://work_packages/69");
  assert.equal(result.parentWorkItemRecordId, 61);
  assert.equal(result.workItem.assigneeLogin, "Dev Integration Admin");
  assert.equal(result.workItem.executionClassification, "Enabler");
  assert.equal(result.workItem.parentId, 61);
  assert.equal(result.workItem.targetPi, "PI-2026-02");
  assert.equal(result.workItem.type, "User story");
  assert.equal(result.workItem.customFields["Owner Repo"], "operator-orchestration-service");
  assert.equal(result.workItem.customFields["Execution Classification"], "Enabler");
  assert.equal(
    result.workItem.customFields["Acceptance Criteria"],
    "- Operator can create one child task through the broker.",
  );
  assert.equal(
    result.workItem.customFields["Definition of Ready"],
    "- Parent feature and PI are already active.",
  );
  assert.equal(
    result.workItem.customFields["Definition of Done"],
    "- Live devint proof recorded.",
  );
  assert.equal(result.creationApplied.execution_classification, "Enabler");
  assert.equal(result.creationApplied.target_pi, "PI-2026-02");
  assert.equal(result.creationApplied.roadmap_version, "PI-2026-02");
  assert.equal(result.creationApplied.status, "ready");
});

test("createDeliveryWorkItem keeps Target PI when roadmap version is read-only", async () => {
  const calls = [];
  const createdRecords = new Map();
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/61"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-02",
              id: 61,
              subject: "Enforce broker plan apply metadata",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        const requestedTypeHref = formPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          {
                            href: "/api/v3/types/13",
                            title: "User story",
                          },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: {
                      href: "/api/v3/statuses/1",
                      title: "new",
                    },
                  },
                },
                schema: {
                  version: readOnlyEmbeddedDeliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const body = JSON.parse(options.body);
        assert.equal(body.customField14, "PI-2026-02");
        assert.equal(body._links.version, undefined);
        const record = {
          _links: {
            status: { title: "new" },
            type: { title: "User story" },
          },
          customField14: "PI-2026-02",
          customField30: "operator-orchestration-service",
          customField31: "Workflow Integration",
          customField32: "PI-2026-02 / local follow-on",
          customField36: body.customField36?.title ?? body.customField36 ?? null,
          id: 70,
          lockVersion: 1,
          subject: "Repair read-only roadmap projection",
        };
        createdRecords.set(70, record);
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify(record),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/70"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(createdRecords.get(70)),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/70"
      ) {
        const body = JSON.parse(options.body);
        assert.equal(body._links.parent.href, "/api/v3/work_packages/61");
        const patched = {
          ...createdRecords.get(70),
          _links: {
            ...createdRecords.get(70)._links,
            parent: body._links.parent,
          },
          lockVersion: 2,
        };
        createdRecords.set(70, patched);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(patched),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.createDeliveryWorkItem({
    deliveryTeam: "Workflow Integration",
    iteration: "PI-2026-02 / local follow-on",
    ownerRepo: "operator-orchestration-service",
    parentRecordId: 61,
    subject: "Repair read-only roadmap projection",
    targetPi: "PI-2026-02",
    type: "User story",
  });

  const createCall = calls.find(
    (call) =>
      call.options.method === "POST" &&
      new URL(call.url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  const createPayload = JSON.parse(createCall.options.body);
  assert.equal(createPayload.customField14, "PI-2026-02");
  assert.equal(createPayload._links.version, undefined);
  assert.equal(result.creationApplied.target_pi, "PI-2026-02");
  assert.equal(result.creationApplied.roadmap_version, undefined);
  assert.deepEqual(result.creationApplied.roadmap_version_projection, {
    applied: false,
    from: null,
    reason: "version_field_read_only",
    status: "external_reconciler_required",
    target_pi: "PI-2026-02",
    to: "PI-2026-02",
    version_field_writable: false,
  });
});

test("createDeliveryWorkItem rejects executable story-level work beneath an uncommitted feature", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/61"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: null,
              id: 61,
              subject: "Improvement: Define the consume-to-PI-planning workflow",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        const requestedTypeHref = formPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          {
                            href: "/api/v3/types/7",
                            title: "User story",
                          },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: {
                      href: "/api/v3/statuses/1",
                      title: "new",
                    },
                  },
                },
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/1",
                          title: "new",
                        },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [],
              },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.createDeliveryWorkItem({
        iteration: "PI-2026-03 / Iteration 1",
        parentRecordId: 61,
        subject: "Improvement: Define the initiative-shell consume model",
        targetPi: "PI-2026-03",
        type: "User story",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "parent_feature_missing_target_pi" &&
      /executable creation requires a PI-committed parent Feature/.test(error.message),
  );
});

test("createDeliveryWorkItem rejects PI-committing a feature through generic create", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/38"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField14: "PI-2026-03",
              id: 38,
              lockVersion: 4,
              subject: "Activate bounded governed AI runtime assist",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const requestPayload = JSON.parse(options.body ?? "{}");
        const requestedTypeHref = requestPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [{ href: "/api/v3/types/4", title: "Feature" }],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { href: "/api/v3/statuses/1", title: "new" },
                  },
                },
                schema: {
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.createDeliveryWorkItem({
        executionClassification: "Enabler",
        iteration: "PI-2026-03 / Iteration 1",
        parentRecordId: 38,
        subject: "Enabler: Define the bounded runtime invocation contract",
        targetPi: "PI-2026-03",
        type: "Feature",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "feature_commit_requires_plan_apply" &&
      /plan\/apply workflow/.test(error.message),
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "POST" &&
        new URL(url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages",
    ),
    false,
  );
});

test("createDeliveryWorkItem defers execution classification when the create form omits it", async () => {
  const calls = [];
  let workItemFetchCount = 0;
  let workItemFormCount = 0;
  let patchCount = 0;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/61"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                priority: { href: "/api/v3/priorities/8", title: "Normal" },
                status: { title: "ready" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              id: 61,
              lockVersion: 3,
              subject: "Enabler: Decide whether extraction is justified",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const requestPayload = JSON.parse(options.body ?? "{}");
        const requestedTypeHref = requestPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          { href: "/api/v3/types/7", title: "User story" },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { title: "new" },
                  },
                },
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/users/1", title: "admin" }],
                    },
                  },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    required: false,
                    type: "Formattable",
                    writable: true,
                  },
                  responsible: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/users/1", title: "admin" }],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/22", title: "ready" }],
                    },
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "ready" },
                type: { title: "User story" },
              },
              id: 69,
              lockVersion: 1,
              subject: "Enabler: Brokerize delivery work-item move",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/69") {
        workItemFetchCount += 1;
        const payload =
          workItemFetchCount >= 3
            ? {
                _links: {
                  assignee: { title: "Dev Integration Admin" },
                  parent: { href: "/api/v3/work_packages/61" },
                  priority: { href: "/api/v3/priorities/8", title: "Normal" },
                  responsible: { title: "Dev Integration Admin" },
                  status: { title: "ready" },
                  type: { title: "User story" },
                },
                customField14: "PI-2026-03",
                customField30: "operator-orchestration-service",
                customField31: "Workflow Integration",
                customField32: "PI-2026-03 / Iteration 1",
                customField33: {
                  format: "markdown",
                  raw: "- Operator can create one child story through the broker.",
                },
                customField34: {
                  format: "markdown",
                  raw: "- Parent feature and PI are already committed.",
                },
                customField35: {
                  format: "markdown",
                  raw: "- Live devint proof recorded.",
                },
                customField36: "Enabler",
                description: {
                  format: "markdown",
                  raw: [
                    "## What This Enables",
                    "",
                    "Create the work item through the broker.",
                    "",
                    "## Why This Matters Now",
                    "",
                    "Need a ready child task for the active broker slice.",
                    "",
                    "## Evidence Expectation",
                    "",
                    "Live devint proof recorded.",
                    "",
                    "## Execution Context",
                    "",
                    "- Owner repo: `operator-orchestration-service`",
                  ].join("\n"),
                },
                id: 69,
                lockVersion: 4,
                subject: "Enabler: Brokerize delivery work-item move",
                updatedAt: "2026-04-25T10:00:00Z",
              }
            : {
                _links: {
                  assignee: { title: "Dev Integration Admin" },
                  parent: { href: "/api/v3/work_packages/61" },
                  priority: { href: "/api/v3/priorities/8", title: "Normal" },
                  responsible: { title: "Dev Integration Admin" },
                  status: { title: "ready" },
                  type: { title: "User story" },
                },
                customField14: "PI-2026-03",
                customField30: "operator-orchestration-service",
                customField31: "Workflow Integration",
                customField32: "PI-2026-03 / Iteration 1",
                customField33: {
                  format: "markdown",
                  raw: "- Operator can create one child story through the broker.",
                },
                customField34: {
                  format: "markdown",
                  raw: "- Parent feature and PI are already committed.",
                },
                customField35: {
                  format: "markdown",
                  raw: "- Live devint proof recorded.",
                },
                description: {
                  format: "markdown",
                  raw: [
                    "## What This Enables",
                    "",
                    "Create the work item through the broker.",
                    "",
                    "## Why This Matters Now",
                    "",
                    "Need a ready child task for the active broker slice.",
                    "",
                    "## Evidence Expectation",
                    "",
                    "Live devint proof recorded.",
                    "",
                    "## Execution Context",
                    "",
                    "- Owner repo: `operator-orchestration-service`",
                  ].join("\n"),
                },
                id: 69,
                lockVersion: workItemFetchCount === 1 ? 2 : 3,
                subject: "Enabler: Brokerize delivery work-item move",
                updatedAt: "2026-04-25T10:00:00Z",
              };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/69/form"
      ) {
        workItemFormCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    required: false,
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/22", title: "ready" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/69") {
        patchCount += 1;
        const responsePayload =
          patchCount === 1
            ? {
                _links: {
                  assignee: { title: "Dev Integration Admin" },
                  parent: { href: "/api/v3/work_packages/61" },
                  priority: { href: "/api/v3/priorities/8", title: "Normal" },
                  responsible: { title: "Dev Integration Admin" },
                  status: { title: "ready" },
                  type: { title: "User story" },
                },
                customField14: "PI-2026-03",
                customField30: "operator-orchestration-service",
                customField31: "Workflow Integration",
                customField32: "PI-2026-03 / Iteration 1",
                customField33: {
                  format: "markdown",
                  raw: "- Operator can create one child story through the broker.",
                },
                customField34: {
                  format: "markdown",
                  raw: "- Parent feature and PI are already committed.",
                },
                customField35: {
                  format: "markdown",
                  raw: "- Live devint proof recorded.",
                },
                id: 69,
                lockVersion: 3,
                subject: "Enabler: Brokerize delivery work-item move",
              }
            : {
                _links: {
                  assignee: { title: "Dev Integration Admin" },
                  parent: { href: "/api/v3/work_packages/61" },
                  priority: { href: "/api/v3/priorities/8", title: "Normal" },
                  responsible: { title: "Dev Integration Admin" },
                  status: { title: "ready" },
                  type: { title: "User story" },
                },
                customField14: "PI-2026-03",
                customField30: "operator-orchestration-service",
                customField31: "Workflow Integration",
                customField32: "PI-2026-03 / Iteration 1",
                customField33: {
                  format: "markdown",
                  raw: "- Operator can create one child story through the broker.",
                },
                customField34: {
                  format: "markdown",
                  raw: "- Parent feature and PI are already committed.",
                },
                customField35: {
                  format: "markdown",
                  raw: "- Live devint proof recorded.",
                },
                customField36: "Enabler",
                id: 69,
                lockVersion: 4,
                subject: "Enabler: Brokerize delivery work-item move",
              };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(responsePayload),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.createDeliveryWorkItem({
    acceptanceCriteria: "- Operator can create one child story through the broker.",
    assigneeLogin: "admin",
    definitionOfDone: "- Live devint proof recorded.",
    definitionOfReady: "- Parent feature and PI are already committed.",
    deliveryTeam: "Workflow Integration",
    description: [
      "## What This Enables",
      "",
      "Create the work item through the broker.",
      "",
      "## Why This Matters Now",
      "",
      "Need a ready child task for the active broker slice.",
      "",
      "## Evidence Expectation",
      "",
      "Live devint proof recorded.",
      "",
      "## Execution Context",
      "",
      "- Owner repo: `operator-orchestration-service`",
    ].join("\n"),
    executionClassification: "Enabler",
    iteration: "PI-2026-03 / Iteration 1",
    ownerRepo: "operator-orchestration-service",
    parentRecordId: 61,
    responsibleLogin: "admin",
    status: "ready",
    subject: "Brokerize delivery work-item move",
    targetPi: "PI-2026-03",
    type: "User story",
  });

  const createCall = calls.find(
    (call) =>
      call.options.method === "POST" &&
      new URL(call.url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  assert.ok(createCall);
  const createPayload = JSON.parse(createCall.options.body);
  assert.equal(createPayload.customField36, undefined);

  const patchCalls = calls.filter(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/69",
  );
  assert.equal(patchCalls.length, 2);
  const deferredPatchPayload = JSON.parse(patchCalls[1].options.body);
  assert.deepEqual(deferredPatchPayload.customField36, {
    href: "/api/v3/custom_options/3602",
    title: "Enabler",
  });
  assert.equal(workItemFormCount, 2);
  assert.equal(result.workItem.executionClassification, "Enabler");
  assert.equal(result.workItem.customFields["Execution Classification"], "Enabler");
});

test("createDeliveryWorkItem rejects blocked status outside the blocker workflow", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/61"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              id: 61,
              subject: "Enabler: Brokerize guided closeout",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const formPayload = JSON.parse(options.body);
        const requestedTypeHref = formPayload?._links?.type?.href ?? null;
        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          { href: "/api/v3/types/7", title: "User story" },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { href: "/api/v3/statuses/1", title: "new" },
                  },
                },
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/3", title: "blocked" },
                        { href: "/api/v3/statuses/1", title: "new" },
                      ],
                    },
                  },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    required: false,
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    required: false,
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.createDeliveryWorkItem({
        description: [
          "## What This Enables",
          "",
          "Create the blocked item.",
          "",
          "## Why This Matters Now",
          "",
          "The blocker path must stay bounded.",
          "",
          "## Evidence Expectation",
          "",
          "Blocked work is recorded through the blocker workflow.",
          "",
          "## Execution Context",
          "",
          "- Owner repo: `operator-orchestration-service`",
        ].join("\n"),
        executionClassification: "Enabler",
        ownerRepo: "operator-orchestration-service",
        parentRecordId: 61,
        status: "blocked",
        subject: "Enabler: Test blocked create rejection",
        targetPi: "PI-2026-03",
        type: "User story",
      }),
    (error) =>
      error?.name === "OpenProjectError" &&
      error.message.includes("Use the blocker workflow to enter blocked status") &&
      error.errorClass === "validation_failure" &&
      error.details === "blocked_requires_blocker_workflow",
  );
});

test("updateDeliveryWorkItem applies bounded workflow fields without exposing arbitrary patch semantics", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                responsible: { title: "admin" },
                status: { title: "ready" },
                type: { title: "Task" },
              },
              customField14: null,
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / Iteration 2",
              customField33: {
                format: "markdown",
                raw: "- Broker mapping supports bounded update semantics.",
              },
              customField34: {
                format: "markdown",
                raw: "- The active broker slice is already admitted.",
              },
              customField35: {
                format: "markdown",
                raw: "- Validation and evidence are attached before completion.",
              },
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Add bounded delivery work-item update mapping.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "The broker update path must preserve the execution contract.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Validation and evidence are attached before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
              updatedAt: "2026-04-21T02:10:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          title: "admin",
                        },
                      ],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          title: "admin",
                        },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/91",
                          title: "in-progress",
                        },
                        {
                          href: "/api/v3/statuses/92",
                          title: "ready",
                        },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                responsible: { title: "admin" },
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / Iteration 2",
              customField33: {
                format: "markdown",
                raw: "- Broker mapping supports bounded update semantics.",
              },
              customField34: {
                format: "markdown",
                raw: "- The active broker slice is already admitted.",
              },
              customField35: {
                format: "markdown",
                raw: "- Validation and evidence are attached before completion.",
              },
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Broker mapping is underway.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "The broker update path must preserve the execution contract.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Validation and evidence are attached before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-21T02:12:00.000Z codex-local: Started broker update implementation.",
                ].join("\n"),
              },
              id: 56,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
              updatedAt: "2026-04-21T02:12:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    assigneeLogin: "admin",
    description: [
      "## What This Achieves",
      "",
      "Broker mapping is underway.",
      "",
      "## Why This Matters Now",
      "",
      "The broker update path must preserve the execution contract.",
      "",
      "## Evidence Expectation",
      "",
      "Validation and evidence are attached before completion.",
      "",
      "## Execution Context",
      "",
      "- Owner repo: `operator-orchestration-service`",
    ].join("\n"),
    recordId: 56,
    status: "in-progress",
    targetPi: "PI-2026-02",
    workNote: "Started broker update implementation.",
    workNoteAuthor: "codex-local",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "POST");
  assert.equal(calls[2].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.lockVersion, 6);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/91");
  assert.equal(patchPayload._links.assignee.href, "/api/v3/users/1");
  assert.equal(patchPayload._links.version.href, "/api/v3/versions/pi-2026-02");
  assert.equal(patchPayload.customField14, "PI-2026-02");
  assert.match(patchPayload.description.raw, /## Operator work notes/);
  assert.match(patchPayload.description.raw, /Started broker update implementation\./);
  assert.equal(result.workItemRecordRef, "openproject://work_packages/56");
  assert.equal(result.workItem.status, "in-progress");
  assert.equal(result.workItem.assigneeLogin, "admin");
  assert.equal(result.changesApplied.target_pi.to, "PI-2026-02");
  assert.equal(result.changesApplied.roadmap_version.to, "PI-2026-02");
});

test("updateDeliveryWorkItem allows terminal-child feature closeout metadata repair", async () => {
  const calls = [];
  const repairedDescription = [
    "## What This Enables",
    "",
    "The completed child scope can close as one feature without reopening delivery work.",
    "",
    "## Benefit Hypothesis",
    "",
    "Graph context is available for later validation planning.",
    "",
    "## Scope Boundaries",
    "",
    "This feature covers manifest schema, graph ingestion, and graph query surfaces only.",
    "",
    "## Evidence Expectation",
    "",
    "Child Review Packets prove the source-backed work.",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `workspace-governance-control-fabric`",
    "- Parent item: #420 Build Workspace Governance Control Fabric foundation",
    "- Delivery team: `Platform Architecture`",
    "- Iteration: `PI-2026-03 / Iteration 1`",
    "",
    "## Operator work notes",
    "",
    "- Metadata repair prepares the parent for stale-open closeout.",
  ].join("\n");
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/435"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Workspace Governance Control Fabric" },
                parent: { href: "/api/v3/work_packages/420" },
                responsible: { title: "Workspace Governance Control Fabric" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "workspace-governance-control-fabric",
              customField31: "Platform Architecture",
              customField32: "PI-2026-03 / Iteration 1",
              description: {
                raw: "## Evidence Expectation\n\nChild evidence exists.",
              },
              id: 435,
              lockVersion: 12,
              subject: "Enabler: Implement manifest ingestion and the runtime control graph",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/420"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Epic" },
              },
              id: 420,
              subject: "Build Workspace Governance Control Fabric foundation",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/435/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/91", title: "in-progress" },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField29: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/420" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 435,
                    subject: "Enabler: Implement manifest ingestion and the runtime control graph",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/435" },
                      status: { title: "done" },
                      type: { title: "User story" },
                    },
                    id: 436,
                    subject: "Enabler: Define governance manifest schema",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/435" },
                      status: { title: "done" },
                      type: { title: "User story" },
                    },
                    id: 437,
                    subject: "Enabler: Ingest contracts into graph nodes and edges",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/435" },
                      status: { title: "done" },
                      type: { title: "User story" },
                    },
                    id: 438,
                    subject: "Enabler: Add graph query API and CLI",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/435"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Workspace Governance Control Fabric" },
                parent: { href: "/api/v3/work_packages/420" },
                responsible: { title: "Workspace Governance Control Fabric" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "workspace-governance-control-fabric",
              customField31: "Platform Architecture",
              customField32: "PI-2026-03 / Iteration 1",
              customField33: {
                format: "markdown",
                raw: "- Schema, ingestion, and query surfaces are complete.",
              },
              customField34: {
                format: "markdown",
                raw: "- Child stories exist for schema, ingestion, and query surfaces.",
              },
              customField35: {
                format: "markdown",
                raw: "- Child stories are done with Review Packets.",
              },
              description: { raw: repairedDescription },
              id: 435,
              subject: "Enabler: Implement manifest ingestion and the runtime control graph",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    acceptanceCriteria: "- Schema, ingestion, and query surfaces are complete.",
    definitionOfDone: "- Child stories are done with Review Packets.",
    definitionOfReady: "- Child stories exist for schema, ingestion, and query surfaces.",
    description: repairedDescription,
    recordId: 435,
  });

  const patchCall = calls.find((call) => call.options.method === "PATCH");
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.customField33.raw, "- Schema, ingestion, and query surfaces are complete.");
  assert.match(patchPayload.description.raw, /## Benefit Hypothesis/);
  assert.equal(result.workItemRecordRef, "openproject://work_packages/435");
});

test("updateDeliveryWorkItem still rejects non-metadata updates on terminal-child active feature", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/435"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/420" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "workspace-governance-control-fabric",
              customField31: "Platform Architecture",
              customField32: "PI-2026-03 / Iteration 1",
              description: {
                raw: "## Evidence Expectation\n\nChild evidence exists.",
              },
              id: 435,
              lockVersion: 12,
              subject: "Enabler: Implement manifest ingestion and the runtime control graph",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/420"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Epic" },
              },
              id: 420,
              subject: "Build Workspace Governance Control Fabric foundation",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/435/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/91", title: "in-progress" },
                      ],
                    },
                  },
                  version: deliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField29: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/435" },
                      status: { title: "done" },
                      type: { title: "User story" },
                    },
                    id: 436,
                    subject: "Enabler: Define governance manifest schema",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 435,
        workNote: "Only adding a note is not a closeout metadata repair.",
        workNoteAuthor: "codex-local",
      }),
    (error) =>
      error?.name === "OpenProjectError" &&
      error.errorClass === "validation_failure" &&
      error.details === "feature_active_requires_leaf_child",
  );
});

test("updateDeliveryWorkItem does not fail when roadmap version is read-only", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Defect" },
              },
              customField14: null,
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / local follow-on",
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Repair canonical Target PI without assuming roadmap version is writable.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "OpenProject marks version read-only in the live form.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Broker keeps the canonical write and reports projection state.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                  "- Delivery team: `Workflow Integration`",
                  "- Iteration: `PI-2026-02 / local follow-on`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Defect: generic writes leave roadmap version drift",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  version: readOnlyEmbeddedDeliveryVersionSchema(),
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        const body = JSON.parse(options.body);
        assert.equal(body.customField14, "PI-2026-02");
        assert.equal(body._links?.version, undefined);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Defect" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / local follow-on",
              id: 56,
              lockVersion: 7,
              subject: "Defect: generic writes leave roadmap version drift",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    recordId: 56,
    targetPi: "PI-2026-02",
  });

  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.customField14, "PI-2026-02");
  assert.equal(patchPayload._links?.version, undefined);
  assert.equal(result.changesApplied.target_pi.to, "PI-2026-02");
  assert.deepEqual(result.changesApplied.roadmap_version_projection, {
    applied: false,
    from: null,
    reason: "version_field_read_only",
    status: "external_reconciler_required",
    target_pi: "PI-2026-02",
    to: "PI-2026-02",
    version_field_writable: false,
  });
});

test("updateDeliveryWorkItem synchronizes execution context when planning repair restates governance fields", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/42" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "platform-engineering",
              customField31: "Platform Engineering",
              customField32: "PI-2026-03 / Iteration 1",
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Moves ART quality and readiness reads onto the broker path.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "The normal operator workflow must stop depending on Rails dump helpers.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Broker-native validation and quality proof must pass before closeout.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `platform-engineering`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Move normal ART quality checks onto the broker-native path",
              updatedAt: "2026-04-25T03:00:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/42"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "User story" },
              },
              description: { raw: "" },
              id: 42,
              lockVersion: 4,
              subject: "Provide broker-native quality and readiness reads",
              updatedAt: "2026-04-25T02:50:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField29: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/42" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField30: "platform-engineering",
              customField31: "Platform Engineering",
              customField32: "PI-2026-03 / Iteration 1",
              description: {
                raw: JSON.parse(options.body).description.raw,
              },
              id: 56,
              lockVersion: 7,
              subject: "Move normal ART quality checks onto the broker-native path",
              updatedAt: "2026-04-25T03:05:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    deliveryTeam: "Platform Engineering",
    iteration: "PI-2026-03 / Iteration 1",
    ownerRepo: "platform-engineering",
    recordId: 56,
    targetPi: "PI-2026-03",
    workNote: "Normalized the planning-repair execution context.",
    workNoteAuthor: "codex-local",
  });

  const patchPayload = JSON.parse(calls.at(-1).options.body);
  assert.match(patchPayload.description.raw, /- Owner repo: `platform-engineering`/);
  assert.match(
    patchPayload.description.raw,
    /- Parent item: #42 Provide broker-native quality and readiness reads/,
  );
  assert.match(patchPayload.description.raw, /- Delivery team: `Platform Engineering`/);
  assert.match(patchPayload.description.raw, /- Iteration: `PI-2026-03 \/ Iteration 1`/);
  assert.match(patchPayload.description.raw, /## Operator work notes/);
  assert.match(
    patchPayload.description.raw,
    /Normalized the planning-repair execution context\./,
  );
  assert.ok(
    patchPayload.description.raw.indexOf("## Execution Context") <
      patchPayload.description.raw.indexOf("## Operator work notes"),
  );
  assert.equal(
    (patchPayload.description.raw.match(/^## Execution Context$/gm) ?? []).length,
    1,
  );
  assert.equal(result.changesApplied.description.to_present, true);
});

test("syncExecutionContextSection replaces a trailing execution context instead of duplicating it", () => {
  const description = [
    "## What This Enables",
    "",
    "The residual runner can now retire cleanly.",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `platform-engineering`",
  ].join("\n");

  const result = syncExecutionContextSection(description, {
    architectureAnchorRef: "openproject://work_packages/277",
    deliveryTeam: "Platform Engineering",
    initiativeFamily: "delivery-art-operator-surfaces",
    iteration: "Program-wide / planning",
    lineageRole: "control-hardening",
    ownerRepo: "platform-engineering",
    parentId: 306,
    parentSubject:
      "Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
    requiredUpstreamRef: "openproject://work_packages/304",
  });

  const executionContextCount = (result.match(/^## Execution Context$/gm) ?? []).length;
  assert.equal(executionContextCount, 1);
  assert.match(
    result,
    /- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface/,
  );
  assert.match(result, /- Initiative family: `delivery-art-operator-surfaces`/);
  assert.match(result, /- Lineage role: `control-hardening`/);
  assert.match(result, /- Architecture anchor: `openproject:\/\/work_packages\/277`/);
  assert.match(result, /- Required upstream: `openproject:\/\/work_packages\/304`/);
  assert.match(result, /- Delivery team: `Platform Engineering`/);
  assert.match(result, /- Iteration: `Program-wide \/ planning`/);
});

test("syncExecutionContextSection preserves execution context position before operator notes", () => {
  const description = [
    "## What This Enables",
    "",
    "The broker can safely rewrite execution metadata.",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `operator-orchestration-service`",
    "",
    "## Operator work notes",
    "",
    "- 2026-04-28T22:00:00.000Z broker: Existing note.",
  ].join("\n");

  const result = syncExecutionContextSection(description, {
    deliveryTeam: "Workflow Integration",
    iteration: "PI-2026-02 / local follow-on",
    ownerRepo: "operator-orchestration-service",
    parentId: 366,
    parentSubject: "Enabler: Enforce shell-to-execution and work-home declaration gates",
  });

  assert.ok(
    result.indexOf("## Execution Context") < result.indexOf("## Operator work notes"),
  );
  assert.equal((result.match(/^## Execution Context$/gm) ?? []).length, 1);
  assert.match(
    result,
    /- Parent item: #366 Enabler: Enforce shell-to-execution and work-home declaration gates/,
  );
  assert.match(result, /- Delivery team: `Workflow Integration`/);
  assert.match(result, /- Iteration: `PI-2026-02 \/ local follow-on`/);
});

test("syncExecutionContextSection removes orphaned execution context bullets left before the heading", () => {
  const description = [
    "## Scope Boundaries",
    "",
    "- Retire the residual runner classification.",
    "- Keep the broker-owned ART workflow off direct Rails reads.",
    "",
    "- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
    "- Delivery team: `Platform Engineering`",
    "- Iteration: `Program-wide / planning`",
    "- Target PI: `PI-2026-03`",
    "- Primary surface: `platform-engineering/products/openproject/runbooks`",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `platform-engineering`",
  ].join("\n");

  const result = syncExecutionContextSection(description, {
    deliveryTeam: "Platform Engineering",
    iteration: "Program-wide / planning",
    ownerRepo: "platform-engineering",
    parentId: 306,
    parentSubject:
      "Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
  });

  const lines = result.split("\n");
  const executionContextHeadingIndex = lines.findIndex(
    (line) => line === "## Execution Context",
  );
  const precedingLine = lines[executionContextHeadingIndex - 1];

  assert.equal(precedingLine, "");
  assert.match(result, /^## Scope Boundaries$/m);
  assert.match(result, /^## Execution Context$/m);
  assert.match(
    result,
    /- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface/,
  );
  assert.equal(
    (
      result.match(
        /- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface/g,
      ) ?? []
    ).length,
    1,
  );
});

test("updateDeliveryWorkItem repairs a malformed description with orphaned execution-context bullets", async () => {
  const calls = [];
  const malformedDescription = [
    "## What This Enables",
    "",
    "The platform can retire the last residual runner path.",
    "",
    "## Benefit Hypothesis",
    "",
    "The admin surface is easier to audit.",
    "",
    "## Scope Boundaries",
    "",
    "- Retire the residual runner classification.",
    "- Do not regress the broker-owned normal ART workflow back to direct Rails-backed reads.",
    "",
    "## Evidence Expectation",
    "",
    "Residual runner removal is verified before parent closeout.",
    "",
    "- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
    "- Delivery team: `Platform Engineering`",
    "- Iteration: `Program-wide / planning`",
    "- Target PI: `PI-2026-03`",
    "- Primary surface: `platform-engineering/products/openproject/runbooks`",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `platform-engineering`",
    "- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
    "- Delivery team: `Platform Engineering`",
    "- Iteration: `Program-wide / planning`",
    "- Target PI: `PI-2026-03`",
    "- Primary surface: `platform-engineering/products/openproject/runbooks`",
    "",
    "## Operator work notes",
    "",
    "- Description repair removes orphaned execution-context bullets.",
  ].join("\n");

  const cleanDescription = [
    "## What This Enables",
    "",
    "The platform can retire the last residual runner path.",
    "",
    "## Benefit Hypothesis",
    "",
    "The admin surface is easier to audit.",
    "",
    "## Scope Boundaries",
    "",
    "- Retire the residual runner classification.",
    "- Do not regress the broker-owned normal ART workflow back to direct Rails-backed reads.",
    "",
    "## Evidence Expectation",
    "",
    "Residual runner removal is verified before parent closeout.",
    "",
    "## Execution Context",
    "",
    "- Owner repo: `platform-engineering`",
    "- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
    "- Delivery team: `Platform Engineering`",
    "- Iteration: `Program-wide / planning`",
    "- Target PI: `PI-2026-03`",
    "- Primary surface: `platform-engineering/products/openproject/runbooks`",
    "",
    "## Operator work notes",
    "",
    "- Description repair removes orphaned execution-context bullets.",
  ].join("\n");

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/322") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Platform Engineering" },
                parent: { href: "/api/v3/work_packages/306" },
                responsible: { title: "Platform Engineering" },
                status: { title: "ready" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "platform-engineering",
              customField31: "Platform Engineering",
              customField32: "Program-wide / planning",
              customField33: {
                format: "markdown",
                raw: "- Residual runner inventory is complete.",
              },
              customField34: {
                format: "markdown",
                raw: "- Replacement read paths are already proven.",
              },
              customField35: {
                format: "markdown",
                raw: "- Residual runner file and references are retired cleanly.",
              },
              description: { raw: malformedDescription },
              id: 322,
              lockVersion: 4,
              subject: "Enabler: Retire residual OpenProject platform-admin Rails runners after the admin surface is proven",
              updatedAt: "2026-04-25T05:47:18Z",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/306") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              id: 306,
              subject: "Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/322/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField29: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField33: {
                    location: "payload",
                    name: "Acceptance Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField34: {
                    location: "payload",
                    name: "Definition of Ready",
                    type: "Formattable",
                    writable: true,
                  },
                  customField35: {
                    location: "payload",
                    name: "Definition of Done",
                    type: "Formattable",
                    writable: true,
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/322") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Platform Engineering" },
                parent: { href: "/api/v3/work_packages/306" },
                responsible: { title: "Platform Engineering" },
                status: { title: "ready" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              customField29: "Enabler",
              customField30: "platform-engineering",
              customField31: "Platform Engineering",
              customField32: "Program-wide / planning",
              customField33: {
                format: "markdown",
                raw: "- Residual runner inventory is complete.",
              },
              customField34: {
                format: "markdown",
                raw: "- Replacement read paths are already proven.",
              },
              customField35: {
                format: "markdown",
                raw: "- Residual runner file and references are retired cleanly.",
              },
              description: {
                raw: JSON.parse(options.body).description.raw,
              },
              id: 322,
              lockVersion: 5,
              subject: "Enabler: Retire residual OpenProject platform-admin Rails runners after the admin surface is proven",
              updatedAt: "2026-04-25T06:00:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 306,
                    subject: "Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/306" },
                      status: { title: "ready" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 322,
                    subject: "Enabler: Retire residual OpenProject platform-admin Rails runners after the admin surface is proven",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/322" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    id: 323,
                    subject: "Enabler: Remove the residual runner file and references",
                  },
                ],
              },
              count: 3,
              offset: 1,
              pageSize: 100,
              total: 3,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    description: cleanDescription,
    recordId: 322,
  });

  const patchPayload = JSON.parse(calls.at(-1).options.body);
  assert.match(patchPayload.description.raw, /^## Scope Boundaries$/m);
  assert.match(patchPayload.description.raw, /^## Execution Context$/m);
  assert.doesNotMatch(
    patchPayload.description.raw,
    /\n\n- Parent item: #306 Replace remaining OpenProject platform-admin Rails internals with a dedicated platform-admin control surface\n- Delivery team: `Platform Engineering`\n- Iteration: `Program-wide \/ planning`\n- Target PI: `PI-2026-03`\n- Primary surface: `platform-engineering\/products\/openproject\/runbooks`\n\n## Execution Context/m,
  );
  assert.equal(result.changesApplied.description.to_present, true);
});

test("updateDeliveryWorkItem rejects PI-committed work without iteration", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: null,
              customField32: null,
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Commit the planning workflow feature.",
                  "",
                  "## Benefit Hypothesis",
                  "",
                  "Keeps PI planning explicit.",
                  "",
                  "## Scope Boundaries",
                  "",
                  "Commit the feature only.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `platform-engineering`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Improvement: Define the consume-to-PI-planning workflow",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                        { href: "/api/v3/custom_options/3603", title: "Improvement" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        targetPi: "PI-2026-03",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "delivery_planning_state_invalid" &&
      /Feature with Target PI must also carry Iteration/.test(error.message),
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" &&
        new URL(url).pathname === "/api/v3/work_packages/56",
    ),
    false,
  );
});

test("updateDeliveryWorkItem rejects PI-committing a feature through generic update", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              id: 56,
              lockVersion: 6,
              subject: "Enabler: Define the invocation and caller-control path",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/38"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "planning" },
                type: { title: "Epic" },
              },
              id: 38,
              lockVersion: 2,
              subject: "Activate bounded governed AI runtime assist",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [{ href: "/api/v3/custom_options/3602", title: "Enabler" }],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        iteration: "PI-2026-03 / Iteration 1",
        recordId: 56,
        targetPi: "PI-2026-03",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "feature_commit_requires_plan_apply" &&
      /plan\/apply workflow/.test(error.message),
  );
  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" &&
        new URL(url).pathname === "/api/v3/work_packages/56",
    ),
    false,
  );
});

test("updateDeliveryWorkItem allows planning repair to restore closeout PI metadata for a terminal-child feature", async () => {
  const calls = [];
  let childStatus = "done";
  let currentPI;
  let patchStatus = 200;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/699"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/698" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField36: "Enabler",
              customField14: currentPI,
              description: { raw: "## Evidence Expectation\n\nChild evidence exists." },
              id: 699,
              lockVersion: 6,
              subject: "Enabler: Establish the durable orchestration control boundary",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/698"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Epic" },
              },
              id: 698,
              subject: "Establish durable workflow orchestration",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/699/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/699" },
                      status: { title: childStatus },
                      type: { title: "User story" },
                    },
                    id: 700,
                    subject: "Define the durable orchestration contract",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/699"
      ) {
        if (patchStatus === 409) return { ok: false, status: 409, text: async () => "{}" };
        const payload = JSON.parse(options.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/698" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: payload.customField14,
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: payload.customField32,
              customField36: "Enabler",
              description: payload.description,
              id: 699,
              lockVersion: 7,
              subject: "Enabler: Establish the durable orchestration control boundary",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    allowTerminalChildCloseoutRepair: true,
    iteration: "PI-2026-03 / Iteration 1",
    recordId: 699,
    targetPi: "PI-2026-03",
    workNote: "Restore closeout-required planning metadata.",
    workNoteAuthor: "codex-local",
  });

  const patchCall = calls.find((call) => call.options.method === "PATCH");
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.customField14, "PI-2026-03");
  assert.equal(patchPayload.customField32, "PI-2026-03 / Iteration 1");
  assert.equal(result.changesApplied.target_pi.to, "PI-2026-03");

  childStatus = "in-progress";
  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        allowTerminalChildCloseoutRepair: true,
        iteration: "PI-2026-03 / Iteration 1",
        recordId: 699,
        targetPi: "PI-2026-03",
        workNote: "Do not restore closeout metadata while leaf work remains open.",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "feature_commit_requires_plan_apply",
  );

  childStatus = "done";
  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        allowTerminalChildCloseoutRepair: true,
        iteration: "PI-2026-03 / Iteration 1",
        ownerRepo: "workspace-governance",
        recordId: 699,
        targetPi: "PI-2026-03",
        workNote: "Do not mix unrelated metadata into closeout repair.",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "feature_commit_requires_plan_apply",
  );

  currentPI = "PI-2026-02";
  childStatus = "ready";
  const carryover = {
    recordId: 699, reviewedPICarryover: true, expectedTargetPi: currentPI, expectedStatus: "new",
    targetPi: "PI-2026-03", iteration: "PI-2026-03 / Iteration 1",
  };
  const carried = await client.updateDeliveryWorkItem(carryover);
  assert.deepEqual(carried.changesApplied.target_pi, { from: currentPI, to: carryover.targetPi });

  const writes = () => calls.filter(call => call.options.method === "PATCH").length;
  const previousWrites = writes();
  await assert.rejects(client.updateDeliveryWorkItem({ ...carryover, expectedTargetPi: "PI-2026-01" }),
    error => error.statusCode === 409 && error.details === "delivery_pi_carryover_changed");
  assert.equal(writes(), previousWrites);
  patchStatus = 409;
  await assert.rejects(client.updateDeliveryWorkItem(carryover), { name: "OpenProjectError", statusCode: 409 });
  assert.equal(writes(), previousWrites + 1);
});

test("updateDeliveryWorkItem rejects entering blocked status through generic update", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-03 / Iteration 1",
              id: 56,
              lockVersion: 6,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/91", title: "in-progress" },
                        { href: "/api/v3/statuses/93", title: "blocked" },
                      ],
                    },
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        status: "blocked",
      }),
    (error) =>
      error?.name === "OpenProjectError" &&
      error.errorClass === "validation_failure" &&
      error.details === "blocked_requires_blocker_workflow",
  );
});

test("updateDeliveryWorkItem rejects clearing active blocker state through generic update", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField84: { title: "workaround" },
                status: { title: "blocked" },
                type: { title: "Task" },
              },
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-03 / Iteration 1",
              customField80: "Current blocker is still active.",
              customField81: "The task cannot resume through generic update.",
              customField82: "mfshaf7",
              customField83: "2026-04-25",
              customField85: "Use the blocker route to clear active blocker state.",
              customField86: "mfshaf7",
              customField87: "2026-04-26",
              id: 56,
              lockVersion: 6,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/91", title: "in-progress" },
                        { href: "/api/v3/statuses/93", title: "blocked" },
                      ],
                    },
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  customField80: {
                    location: "payload",
                    name: "Blocker Statement",
                    type: "String",
                    writable: true,
                  },
                  customField81: {
                    location: "payload",
                    name: "Blocker Impact",
                    type: "Formattable",
                    writable: true,
                  },
                  customField82: {
                    location: "payload",
                    name: "Blocker Owner",
                    type: "String",
                    writable: true,
                  },
                  customField83: {
                    location: "payload",
                    name: "Blocker Discovered On",
                    type: "Date",
                    writable: true,
                  },
                  customField84: {
                    location: "_links",
                    name: "Blocker Decision Path",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/2", title: "workaround" },
                      ],
                    },
                  },
                  customField85: {
                    location: "payload",
                    name: "Blocker Justification",
                    type: "Formattable",
                    writable: true,
                  },
                  customField86: {
                    location: "payload",
                    name: "Blocker Follow-Up Owner",
                    type: "String",
                    writable: true,
                  },
                  customField87: {
                    location: "payload",
                    name: "Blocker Review Date",
                    type: "Date",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        status: "in-progress",
      }),
    (error) =>
      error?.name === "OpenProjectError" &&
      error.errorClass === "validation_failure" &&
      error.details === "blocker_clear_requires_blocker_workflow",
  );
});

test("moveDeliveryWorkItem rejects moving a user story under an uncommitted feature", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/80"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "new" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-03",
              id: 80,
              lockVersion: 4,
              subject: "Improvement: Define the initiative-shell consume model",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/90"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/277" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: null,
              id: 90,
              lockVersion: 2,
              subject: "Improvement: Define the consume-to-PI-planning workflow",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      type: { title: "User story" },
                    },
                    customField14: "PI-2026-03",
                    id: 80,
                    subject: "Improvement: Define the initiative-shell consume model",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/277" },
                      type: { title: "Feature" },
                    },
                    customField14: null,
                    id: 90,
                    subject: "Improvement: Define the consume-to-PI-planning workflow",
                  },
                  {
                    _links: {
                      type: { title: "Epic" },
                    },
                    id: 277,
                    subject: "Establish the governed consume-to-PI-planning workflow for Workspace Delivery ART",
                  },
                ],
              },
              count: 3,
              offset: 1,
              pageSize: 100,
              total: 3,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.moveDeliveryWorkItem({
        newParentRecordId: 90,
        recordId: 80,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "new_parent_missing_target_pi" &&
      /executable moves require a PI-committed parent Feature/.test(error.message),
  );
});

test("moveDeliveryWorkItem rejects removing the last leaf child from an active committed feature", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/80"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-03",
              id: 80,
              lockVersion: 4,
              subject: "Enabler: Define the invocation and caller-control path",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/90"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              id: 90,
              lockVersion: 2,
              subject: "Enabler: Define the model-profile and audit contract",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    customField14: "PI-2026-03",
                    id: 80,
                    subject: "Enabler: Define the invocation and caller-control path",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 61,
                    subject: "Enabler: Define the invocation and caller-control path",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 90,
                    subject: "Enabler: Define the model-profile and audit contract",
                  },
                  {
                    _links: {
                      status: { title: "planning" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Activate bounded governed AI runtime assist",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.moveDeliveryWorkItem({
        newParentRecordId: 90,
        recordId: 80,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "feature_active_requires_leaf_child" &&
      /active committed Feature/.test(error.message),
  );
});

test("updateDeliveryWorkItem rejects malformed completion evidence on done items before patching", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                responsible: { title: "admin" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Operator Orchestration Service",
              customField32: "PI-2026-02 / Iteration 2",
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Broker mapping is complete.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "The broker update path must preserve the execution contract.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Validation and evidence are attached before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: operator-orchestration-service",
                  "- Delivery team: Operator Orchestration Service",
                  "- Iteration: PI-2026-02 / Iteration 2",
                  "",
                  "## Completion Summary",
                  "",
                  "Completed the broker mapping slice.",
                  "",
                  "## Changed Surfaces",
                  "",
                  "- src/openproject-client.js",
                  "",
                  "## Test Result Evidence",
                  "",
                  "- PASS: `npm test`",
                  "",
                  "## Validation Evidence",
                  "",
                  "- PASS: `git diff --check`",
                  "- 2026-04-24T00:23:26.494Z broker: malformed completion note landed here.",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
              updatedAt: "2026-04-21T02:12:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        workNote: "Touching the done record without fixing the malformed completion body.",
        workNoteAuthor: "codex-local",
      }),
    (error) => {
      assert.equal(error.name, "OpenProjectError");
      assert.equal(error.statusCode, 422);
      assert.equal(error.details, "completion_evidence_invalid");
      assert.match(error.message, /Completion evidence does not meet the ART closeout standard/);
      return true;
    },
  );

  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/56",
    ),
    false,
  );
});

test("updateDeliveryWorkItem keeps work notes inside the operator note section on done items", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                responsible: { title: "admin" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / local follow-on",
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Keeps ART closeout writes bounded to the broker surface.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Follow-up work notes must not break a completed record.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Operator notes stay separate from completion evidence.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                  "- Delivery team: `Workflow Integration`",
                  "- Iteration: `PI-2026-02 / local follow-on`",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-24T00:23:07.476Z accepted-idea-delivery-smoke: Existing completion note.",
                  "",
                  "## Completion Summary",
                  "",
                  "Closed the broker-side ART guard slice.",
                  "",
                  "## Changed Surfaces",
                  "",
                  "- `src/openproject-client.js`: keeps completion notes inside operator work notes.",
                  "",
                  "## Test Result Evidence",
                  "",
                  "- PASS: `npm test`",
                  "",
                  "## Validation Evidence",
                  "",
                  "- PASS: `npm run validate:completion-evidence -- payload.json`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Keep completion-note insertion bounded inside operator notes",
              updatedAt: "2026-04-24T01:10:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  version: deliveryVersionSchema(),
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        const patchPayload = JSON.parse(options.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                responsible: { title: "admin" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / local follow-on",
              description: patchPayload.description,
              id: 56,
              lockVersion: 7,
              subject: "Keep completion-note insertion bounded inside operator notes",
              updatedAt: "2026-04-24T01:12:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryWorkItem({
    recordId: 56,
    workNote: "Follow-up proof stayed inside the operator note section.",
    workNoteAuthor: "broker",
  });

  const patchCall = calls.find(
    ({ url, options }) =>
      options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/56",
  );
  const patchPayload = JSON.parse(patchCall.options.body);
  const sections = readMarkdownSections(patchPayload.description.raw);
  assert.equal(patchPayload._links.version.href, "/api/v3/versions/pi-2026-02");
  assert.match(
    sections.get("Operator work notes"),
    /Follow-up proof stayed inside the operator note section\./,
  );
  assert.equal(
    sections.get("Validation Evidence"),
    "- PASS: `npm run validate:completion-evidence -- payload.json`",
  );
  assert.equal(result.workItem.status, "done");
});

test("updateDeliveryWorkItem rejects generic completion through the update surface", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              id: 56,
              lockVersion: 6,
              subject: "Add bounded delivery work-item update mapping in the broker service layer",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _embedded: { schema: {} } }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        status: "done",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "completion_requires_evidence",
  );
  assert.equal(calls.at(-1).options.method, "POST");
});

test("updateDeliveryWorkItem rejects weak done-state narrative before patching OpenProject", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/56"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "admin" },
                responsible: { title: "admin" },
                status: { title: "done" },
                type: { title: "Task" },
              },
              customField14: "PI-2026-02",
              customField30: "operator-orchestration-service",
              customField31: "Workflow Integration",
              customField32: "PI-2026-02 / local follow-on",
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Tighten the ART completion evidence preflight.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Validation and evidence are attached before completion.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                  "- Delivery team: `Workflow Integration`",
                  "- Iteration: `PI-2026-02 / local follow-on`",
                  "",
                  "## Completion Summary",
                  "",
                  "Hardened the ART closeout path before broker writes.",
                  "",
                  "## Changed Surfaces",
                  "",
                  "- `src/openproject-client.js`: validates done-state narrative before patching OpenProject.",
                  "",
                  "## Test Result Evidence",
                  "",
                  "- PASS: `npm test`",
                  "",
                  "## Validation Evidence",
                  "",
                  "- PASS: `npm run validate:completion-evidence`",
                ].join("\n"),
              },
              id: 56,
              lockVersion: 6,
              subject: "Fail closed on ART completion evidence format before broker writes",
              updatedAt: "2026-04-24T00:10:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/56/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          title: "admin",
                        },
                      ],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/1",
                          title: "admin",
                        },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/statuses/91",
                          title: "done",
                        },
                      ],
                    },
                  },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryWorkItem({
        recordId: 56,
        workNote: "Tried to add one more follow-up note.",
        workNoteAuthor: "codex-local",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "done_narrative_invalid" &&
      /Narrative headings: Why This Matters Now/.test(error.message),
  );

  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/56",
    ),
    false,
  );
});

test("moveDeliveryWorkItem applies bounded hierarchy mutation semantics", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/63"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-02",
              description: {
                raw: [
                  "## Purpose",
                  "",
                  "Move the delivery work-item path behind the broker.",
                ].join("\n"),
              },
              id: 63,
              lockVersion: 4,
              subject: "Enabler: Brokerize delivery work-item move",
              updatedAt: "2026-04-21T07:00:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/75"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "in-progress" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-02",
              id: 75,
              lockVersion: 2,
              subject: "Enabler: Another delivery control slice",
              updatedAt: "2026-04-21T07:00:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Productize governed local-agent platform",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-02",
                    id: 61,
                    subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    id: 63,
                    subject: "Enabler: Brokerize delivery work-item move",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "new" },
                      type: { title: "User story" },
                    },
                    id: 64,
                    subject: "Enabler: Brokerize delivery work-item update",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-02",
                    id: 75,
                    subject: "Enabler: Another delivery control slice",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/63"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/75" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-02",
              description: {
                raw: [
                  "## Purpose",
                  "",
                  "Move the delivery work-item path behind the broker.",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-21T07:05:00.000Z codex-local: Moving this task under the new feature parent.",
                ].join("\n"),
              },
              id: 63,
              subject: "Enabler: Brokerize delivery work-item move",
              updatedAt: "2026-04-21T07:05:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.moveDeliveryWorkItem({
    newParentRecordId: 75,
    recordId: 63,
    workNote: "Moving this task under the new feature parent.",
    workNoteAuthor: "codex-local",
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "GET");
  assert.equal(calls[2].options.method, "GET");
  assert.equal(calls[3].options.method, "PATCH");
  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/63",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.lockVersion, 4);
  assert.equal(patchPayload._links.parent.href, "/api/v3/work_packages/75");
  assert.match(patchPayload.description.raw, /## Operator work notes/);
  assert.match(patchPayload.description.raw, /Moving this task under the new feature parent\./);
  assert.equal(result.previousParentWorkItemRecordId, 61);
  assert.equal(result.workItem.executionClassification, "Enabler");
  assert.equal(result.workItem.parentId, 75);
  assert.equal(result.workItem.type, "User story");
  assert.equal(result.noteApplied, "description_section");
});

test("moveDeliveryWorkItem repairs a retired root work item still inside the delivery project", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/328"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "retired" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-03",
              description: {
                raw: [
                  "## What This Enables",
                  "",
                  "Retired duplicate safe-write retry scope remains structurally visible in ART.",
                  "",
                  "## Why This Matters Now",
                  "",
                  "Root non-Epic items violate the delivery taxonomy even after retirement.",
                  "",
                  "## Evidence Expectation",
                  "",
                  "Repair the hierarchy through the supported move route.",
                  "",
                  "## Execution Context",
                  "",
                  "- Owner repo: `operator-orchestration-service`",
                ].join("\n"),
              },
              id: 328,
              lockVersion: 3,
              subject: "Enabler: Add safe lock-version retry for broker PATCH-based ART write workflows",
              updatedAt: "2026-04-25T05:41:57Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/311"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/304" },
                status: { title: "done" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              id: 311,
              lockVersion: 5,
              subject: "Enabler: Harden ART writes with safe retry, idempotency, and duplicate-note protection",
              updatedAt: "2026-04-25T05:30:00Z",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        assert.equal(parsedUrl.searchParams.get("filters"), "[]");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "done" },
                      type: { title: "Epic" },
                    },
                    id: 304,
                    subject: "Establish seamless broker-owned ART workflow and zero-Rails normal operator path",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/304" },
                      status: { title: "done" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 311,
                    subject: "Enabler: Harden ART writes with safe retry, idempotency, and duplicate-note protection",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/311" },
                      status: { title: "done" },
                      type: { title: "User story" },
                    },
                    customField14: "PI-2026-03",
                    id: 329,
                    subject: "Enabler: Add safe lock-version retry for broker PATCH-based ART write workflows",
                  },
                  {
                    _links: {
                      status: { title: "retired" },
                      type: { title: "User story" },
                    },
                    customField14: "PI-2026-03",
                    id: 328,
                    subject: "Enabler: Add safe lock-version retry for broker PATCH-based ART write workflows",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/328"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/311" },
                status: { title: "retired" },
                type: { title: "User story" },
              },
              customField14: "PI-2026-03",
              description: {
                raw: JSON.parse(options.body).description.raw,
              },
              id: 328,
              subject: "Enabler: Add safe lock-version retry for broker PATCH-based ART write workflows",
              updatedAt: "2026-04-25T12:10:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.moveDeliveryWorkItem({
    newParentRecordId: 311,
    recordId: 328,
    workNote: "Reattached this retired duplicate under the owning feature.",
    workNoteAuthor: "codex-local",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/328",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.lockVersion, 3);
  assert.equal(patchPayload._links.parent.href, "/api/v3/work_packages/311");
  assert.equal(result.previousParentWorkItemRecordId, null);
  assert.equal(result.workItem.parentId, 311);
  assert.equal(result.workItem.status, "retired");
  assert.equal(result.noteApplied, "description_section");
});

test("manageDeliveryBlocker rejects actions outside the canonical blocker contract", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async () => {
      throw new Error("OpenProject must not be called for an invalid blocker action");
    },
  });

  await assert.rejects(
    () =>
      client.manageDeliveryBlocker({
        action: "record",
        recordId: 64,
      }),
    (error) =>
      error.message === "action must be set or clear." &&
      error.details === "invalid_blocker_action",
  );
});

test("manageDeliveryBlocker applies the bounded blocker set workflow", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/64"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              id: 64,
              lockVersion: 7,
              subject: "Enabler: Brokerize delivery blocker management",
              updatedAt: "2026-04-21T08:00:00Z",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/64/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                        { href: "/api/v3/statuses/3", title: "blocked" },
                      ],
                    },
                  },
                  customField80: {
                    location: "payload",
                    name: "Blocker Statement",
                    type: "String",
                    writable: true,
                  },
                  customField81: {
                    location: "payload",
                    name: "Blocker Impact",
                    type: "Formattable",
                    writable: true,
                  },
                  customField82: {
                    location: "payload",
                    name: "Blocker Owner",
                    type: "String",
                    writable: true,
                  },
                  customField83: {
                    location: "payload",
                    name: "Blocker Discovered On",
                    type: "Date",
                    writable: true,
                  },
                  customField84: {
                    location: "_links",
                    name: "Blocker Decision Path",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "remove" },
                        { href: "/api/v3/custom_options/2", title: "workaround" },
                      ],
                    },
                  },
                  customField85: {
                    location: "payload",
                    name: "Blocker Justification",
                    type: "Formattable",
                    writable: true,
                  },
                  customField86: {
                    location: "payload",
                    name: "Blocker Follow-Up Owner",
                    type: "String",
                    writable: true,
                  },
                  customField87: {
                    location: "payload",
                    name: "Blocker Review Date",
                    type: "Date",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/64"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField84: { title: "workaround" },
                status: { title: "blocked" },
                type: { title: "Task" },
              },
              customField80: "Current blocker workflow still depends on the platform-side runner.",
              customField81: "Execution proof cannot continue until the blocker workflow is broker-owned.",
              customField82: "mfshaf7",
              customField83: "2026-04-21",
              customField85: "Lift the existing blocker semantics behind the broker before continuing.",
              customField86: "mfshaf7",
              customField87: "2026-04-24",
              id: 64,
              subject: "Enabler: Brokerize delivery blocker management",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryBlocker({
    action: "set",
    blockerDecisionPath: "workaround",
    blockerDiscoveredOn: "2026-04-21",
    blockerFollowUpOwner: "mfshaf7",
    blockerImpact: "Execution proof cannot continue until the blocker workflow is broker-owned.",
    blockerJustification: "Lift the existing blocker semantics behind the broker before continuing.",
    blockerOwner: "mfshaf7",
    blockerReviewDate: "2026-04-24",
    blockerStatement: "Current blocker workflow still depends on the platform-side runner.",
    recordId: 64,
  });

  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "POST");
  assert.equal(calls[2].options.method, "PATCH");
  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.lockVersion, 7);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/3");
  assert.equal(patchPayload._links.customField84.href, "/api/v3/custom_options/2");
  assert.equal(
    patchPayload.customField80,
    "Current blocker workflow still depends on the platform-side runner.",
  );
  assert.equal(result.actionApplied, "set");
  assert.equal(result.workItem.status, "blocked");
  assert.equal(result.blocker.decision_path, "workaround");
  assert.equal(result.blocker.review_date, "2026-04-24");
});

test("manageDeliveryBlocker clears blocker fields and resumes a non-blocked status", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/64"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField84: { title: "workaround" },
                status: { title: "blocked" },
                type: { title: "Task" },
              },
              customField80: "Current blocker workflow still depends on the platform-side runner.",
              customField81: "Execution proof cannot continue until the blocker workflow is broker-owned.",
              customField82: "mfshaf7",
              customField83: "2026-04-21",
              customField85: "Lift the existing blocker semantics behind the broker before continuing.",
              customField86: "mfshaf7",
              customField87: "2026-04-24",
              id: 64,
              lockVersion: 8,
              subject: "Enabler: Brokerize delivery blocker management",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/64/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                        { href: "/api/v3/statuses/3", title: "blocked" },
                      ],
                    },
                  },
                  customField80: {
                    location: "payload",
                    name: "Blocker Statement",
                    type: "String",
                    writable: true,
                  },
                  customField81: {
                    location: "payload",
                    name: "Blocker Impact",
                    type: "Formattable",
                    writable: true,
                  },
                  customField82: {
                    location: "payload",
                    name: "Blocker Owner",
                    type: "String",
                    writable: true,
                  },
                  customField83: {
                    location: "payload",
                    name: "Blocker Discovered On",
                    type: "Date",
                    writable: true,
                  },
                  customField84: {
                    location: "_links",
                    name: "Blocker Decision Path",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "remove" },
                        { href: "/api/v3/custom_options/2", title: "workaround" },
                      ],
                    },
                  },
                  customField85: {
                    location: "payload",
                    name: "Blocker Justification",
                    type: "Formattable",
                    writable: true,
                  },
                  customField86: {
                    location: "payload",
                    name: "Blocker Follow-Up Owner",
                    type: "String",
                    writable: true,
                  },
                  customField87: {
                    location: "payload",
                    name: "Blocker Review Date",
                    type: "Date",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/64"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Task" },
              },
              customField80: null,
              customField81: null,
              customField82: null,
              customField83: null,
              customField85: null,
              customField86: null,
              customField87: null,
              id: 64,
              subject: "Enabler: Brokerize delivery blocker management",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryBlocker({
    action: "clear",
    recordId: 64,
    resumeStatus: "in-progress",
  });

  const patchPayload = JSON.parse(calls[2].options.body);
  assert.equal(patchPayload.lockVersion, 8);
  assert.equal(patchPayload._links.status.href, "/api/v3/statuses/2");
  assert.deepEqual(patchPayload._links.customField84, { href: null, title: null });
  assert.equal(patchPayload.customField80, null);
  assert.equal(result.actionApplied, "clear");
  assert.equal(result.workItem.status, "in-progress");
  assert.equal(result.blocker.statement, null);
  assert.equal(result.blocker.decision_path, null);
});

test("manageDeliveryBlocker rejects resume statuses outside active execution posture", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/64"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField84: { title: "workaround" },
                status: { title: "blocked" },
                type: { title: "Task" },
              },
              customField80: "Current blocker workflow still depends on the platform-side runner.",
              customField81: "Execution proof cannot continue until the blocker workflow is broker-owned.",
              customField82: "mfshaf7",
              customField83: "2026-04-21",
              customField85: "Lift the existing blocker semantics behind the broker before continuing.",
              customField86: "mfshaf7",
              customField87: "2026-04-24",
              id: 64,
              lockVersion: 8,
              subject: "Enabler: Brokerize delivery blocker management",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/64/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                        { href: "/api/v3/statuses/4", title: "done" },
                      ],
                    },
                  },
                  customField80: {
                    location: "payload",
                    name: "Blocker Statement",
                    type: "String",
                    writable: true,
                  },
                  customField81: {
                    location: "payload",
                    name: "Blocker Impact",
                    type: "Formattable",
                    writable: true,
                  },
                  customField82: {
                    location: "payload",
                    name: "Blocker Owner",
                    type: "String",
                    writable: true,
                  },
                  customField83: {
                    location: "payload",
                    name: "Blocker Discovered On",
                    type: "Date",
                    writable: true,
                  },
                  customField84: {
                    location: "_links",
                    name: "Blocker Decision Path",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "remove" },
                        { href: "/api/v3/custom_options/2", title: "workaround" },
                      ],
                    },
                  },
                  customField85: {
                    location: "payload",
                    name: "Blocker Justification",
                    type: "Formattable",
                    writable: true,
                  },
                  customField86: {
                    location: "payload",
                    name: "Blocker Follow-Up Owner",
                    type: "String",
                    writable: true,
                  },
                  customField87: {
                    location: "payload",
                    name: "Blocker Review Date",
                    type: "Date",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.manageDeliveryBlocker({
        action: "clear",
        recordId: 64,
        resumeStatus: "done",
      }),
    (error) =>
      error?.name === "OpenProjectError" &&
      error.errorClass === "validation_failure" &&
      error.details === "invalid_resume_status" &&
      error.message.includes("resume_status must be one of: new, ready, in-progress"),
  );
});

test("manageDeliveryParking parks a work item, clears blocker fields, and appends a work note", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/66"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "ready" },
                type: { title: "Task" },
                customField31: { title: null },
                customField34: { title: null },
              },
              customField32: null,
              customField33: null,
              customField41: "Temporary blocker statement",
              customField42: "Temporary blocker impact",
              customField43: "mfshaf7",
              customField44: "2026-04-21",
              customField45: "workaround",
              customField46: "Proof must complete first.",
              customField47: "mfshaf7",
              customField48: "2026-04-21",
              description: {
                raw: [
                  "## Purpose",
                  "",
                  "Move delivery parking and resume behind a broker-owned internal API.",
                ].join("\n"),
              },
              id: 66,
              lockVersion: 3,
              subject: "Enabler: Brokerize delivery parking and resume",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/66/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/10", title: "ready" },
                        { href: "/api/v3/statuses/11", title: "parked" },
                        { href: "/api/v3/statuses/12", title: "retired" },
                      ],
                    },
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "defer" },
                        { href: "/api/v3/custom_options/2", title: "retire" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Parking Decision",
                  },
                  customField32: {
                    fieldFormat: "string",
                    name: "Parking Reason",
                  },
                  customField33: {
                    fieldFormat: "date",
                    name: "Parking Review Date",
                  },
                  customField34: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3", title: "superseded" },
                        { href: "/api/v3/custom_options/4", title: "duplicate" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Retirement Reason",
                  },
                  customField41: { fieldFormat: "string", name: "Blocker Statement" },
                  customField42: { fieldFormat: "string", name: "Blocker Impact" },
                  customField43: { fieldFormat: "string", name: "Blocker Owner" },
                  customField44: { fieldFormat: "date", name: "Blocker Discovered On" },
                  customField45: { fieldFormat: "string", name: "Blocker Decision Path" },
                  customField46: { fieldFormat: "string", name: "Blocker Justification" },
                  customField47: { fieldFormat: "string", name: "Blocker Follow-Up Owner" },
                  customField48: { fieldFormat: "date", name: "Blocker Review Date" },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/66"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "parked" },
                type: { title: "Task" },
                customField31: { title: "defer" },
                customField34: { title: null },
              },
              customField32: "Hold this task outside active scope until the next slice starts.",
              customField33: "2026-05-01",
              customField41: null,
              customField42: null,
              customField43: null,
              customField44: null,
              customField45: null,
              customField46: null,
              customField47: null,
              customField48: null,
              description: {
                raw: [
                  "## Purpose",
                  "",
                  "Move delivery parking and resume behind a broker-owned internal API.",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-21T00:00:00.000Z codex-local: Parking proof is running through the broker route.",
                ].join("\n"),
              },
              id: 66,
              subject: "Enabler: Brokerize delivery parking and resume",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryParking({
    action: "park",
    parkDecision: "defer",
    parkReason: "Hold this task outside active scope until the next slice starts.",
    parkReviewDate: "2026-05-01",
    recordId: 66,
    workNote: "Parking proof is running through the broker route.",
    workNoteAuthor: "codex-local",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/66",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload._links.status.title, "parked");
  assert.equal(patchPayload._links.customField31.title, "defer");
  assert.equal(
    patchPayload.customField32,
    "Hold this task outside active scope until the next slice starts.",
  );
  assert.equal(patchPayload.customField33, "2026-05-01");
  assert.equal(patchPayload.customField41, null);
  assert.match(patchPayload.description.raw, /## Operator work notes/);
  assert.equal(result.actionApplied, "park");
  assert.equal(result.parking.decision, "defer");
  assert.equal(result.parking.review_date, "2026-05-01");
  assert.equal(result.noteApplied, "description_section");
  assert.deepEqual(result.changesApplied.blocker_fields_cleared, [
    "statement",
    "impact",
    "owner",
    "discovered_on",
    "decision_path",
    "justification",
    "follow_up_owner",
    "review_date",
  ]);
  assert.equal(result.workItem.status, "parked");
});

test("manageDeliveryParking retires PI-committed story work and clears stale PI commitment", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/346"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "ready" },
                type: { title: "User story" },
                customField31: { title: null },
                customField34: { title: null },
              },
              customField14: "PI-2026-03",
              customField39: "PI-2026-03 / Iteration 1",
              customField32: null,
              customField33: null,
              customField41: null,
              customField42: null,
              customField43: null,
              customField44: null,
              customField45: null,
              customField46: null,
              customField47: null,
              customField48: null,
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Preserve the broker-first drift path until it is explicitly retired.",
                ].join("\n"),
              },
              dueDate: "2026-04-25",
              id: 346,
              lockVersion: 6,
              startDate: "2026-04-21",
              subject: "User story: Preserve a broker-first governed triage path",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/346/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/10", title: "ready" },
                        { href: "/api/v3/statuses/12", title: "retired" },
                      ],
                    },
                  },
                  customField14: {
                    fieldFormat: "string",
                    location: "payload",
                    name: "Target PI",
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "defer" },
                        { href: "/api/v3/custom_options/2", title: "retire" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Parking Decision",
                  },
                  customField32: {
                    fieldFormat: "string",
                    name: "Parking Reason",
                  },
                  customField33: {
                    fieldFormat: "date",
                    name: "Parking Review Date",
                  },
                  customField34: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3", title: "superseded" },
                        { href: "/api/v3/custom_options/4", title: "duplicate" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Retirement Reason",
                  },
                  customField39: {
                    fieldFormat: "string",
                    location: "payload",
                    name: "Iteration",
                  },
                  customField41: { fieldFormat: "string", name: "Blocker Statement" },
                  customField42: { fieldFormat: "string", name: "Blocker Impact" },
                  customField43: { fieldFormat: "string", name: "Blocker Owner" },
                  customField44: { fieldFormat: "date", name: "Blocker Discovered On" },
                  customField45: { fieldFormat: "string", name: "Blocker Decision Path" },
                  customField46: { fieldFormat: "string", name: "Blocker Justification" },
                  customField47: { fieldFormat: "string", name: "Blocker Follow-Up Owner" },
                  customField48: { fieldFormat: "date", name: "Blocker Review Date" },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/346"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "retired" },
                type: { title: "User story" },
                customField31: { title: "retire" },
                customField34: { title: "superseded" },
              },
              customField14: null,
              customField39: "Not committed to a PI iteration yet.",
              customField32:
                "This broker-first path was superseded by the #38-aligned central governance consumer tranche.",
              customField33: null,
              customField41: null,
              customField42: null,
              customField43: null,
              customField44: null,
              customField45: null,
              customField46: null,
              customField47: null,
              customField48: null,
              description: {
                raw: [
                  "## What This Achieves",
                  "",
                  "Preserve the broker-first drift path until it is explicitly retired.",
                  "",
                  "## Operator work notes",
                  "",
                  "- 2026-04-26T00:00:00.000Z codex-local: Retire the superseded broker-first path after the #38 replan.",
                ].join("\n"),
              },
              dueDate: null,
              id: 346,
              startDate: null,
              subject: "User story: Preserve a broker-first governed triage path",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryParking({
    action: "park",
    parkDecision: "retire",
    parkReason:
      "This broker-first path was superseded by the #38-aligned central governance consumer tranche.",
    recordId: 346,
    retirementReason: "superseded",
    workNote: "Retire the superseded broker-first path after the #38 replan.",
    workNoteAuthor: "codex-local",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/346",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload._links.status.title, "retired");
  assert.equal(patchPayload._links.customField31.title, "retire");
  assert.equal(patchPayload._links.customField34.title, "superseded");
  assert.equal(patchPayload.customField14, null);
  assert.equal(
    patchPayload.customField39,
    "Not committed to a PI iteration yet.",
  );
  assert.equal(patchPayload.startDate, null);
  assert.equal(patchPayload.dueDate, null);
  assert.deepEqual(result.changesApplied.target_pi, {
    from: "PI-2026-03",
    to: null,
  });
  assert.deepEqual(result.changesApplied.iteration, {
    from: "PI-2026-03 / Iteration 1",
    to: "Not committed to a PI iteration yet.",
  });
  assert.deepEqual(result.changesApplied.start_date, {
    from: "2026-04-21",
    to: null,
  });
  assert.deepEqual(result.changesApplied.due_date, {
    from: "2026-04-25",
    to: null,
  });
  assert.equal(result.workItem.status, "retired");
  assert.equal(result.workItem.startDate, null);
  assert.equal(result.workItem.dueDate, null);
  assert.equal(result.workItem.targetPi, null);
  assert.equal(result.parking.decision, "retire");
  assert.equal(result.parking.retirement_reason, "superseded");
});

test("manageDeliveryParking retires an Epic whose form omits Iteration", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/698"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "parked" },
                type: { title: "Epic" },
                customField31: { title: "defer" },
                customField34: { title: null },
              },
              customField14: null,
              customField32: "Preserve completed durable-orchestration foundations.",
              customField33: "2026-09-15",
              customField41: null,
              customField42: null,
              customField43: null,
              customField44: null,
              customField45: null,
              customField46: null,
              customField47: null,
              customField48: null,
              description: { raw: "## What This Initiative Achieves\n\nPreserve history." },
              dueDate: null,
              id: 698,
              lockVersion: 12,
              startDate: null,
              subject: "Build durable governance orchestration runtime",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/698/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/11", title: "parked" },
                        { href: "/api/v3/statuses/12", title: "retired" },
                      ],
                    },
                  },
                  customField14: {
                    fieldFormat: "string",
                    location: "payload",
                    name: "Target PI",
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "defer" },
                        { href: "/api/v3/custom_options/2", title: "retire" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Parking Decision",
                  },
                  customField32: { fieldFormat: "string", name: "Parking Reason" },
                  customField33: { fieldFormat: "date", name: "Parking Review Date" },
                  customField34: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3", title: "superseded" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Retirement Reason",
                  },
                  customField41: { fieldFormat: "string", name: "Blocker Statement" },
                  customField42: { fieldFormat: "string", name: "Blocker Impact" },
                  customField43: { fieldFormat: "string", name: "Blocker Owner" },
                  customField44: { fieldFormat: "date", name: "Blocker Discovered On" },
                  customField45: { fieldFormat: "string", name: "Blocker Decision Path" },
                  customField46: { fieldFormat: "string", name: "Blocker Justification" },
                  customField47: { fieldFormat: "string", name: "Blocker Follow-Up Owner" },
                  customField48: { fieldFormat: "date", name: "Blocker Review Date" },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/698"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "retired" },
                type: { title: "Epic" },
                customField31: { title: "retire" },
                customField34: { title: "superseded" },
              },
              customField14: null,
              customField32: "Epic 698 is superseded as an active delivery vehicle.",
              customField33: null,
              customField41: null,
              customField42: null,
              customField43: null,
              customField44: null,
              customField45: null,
              customField46: null,
              customField47: null,
              customField48: null,
              description: { raw: "## What This Initiative Achieves\n\nPreserve history." },
              dueDate: null,
              id: 698,
              startDate: null,
              subject: "Build durable governance orchestration runtime",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryParking({
    action: "park",
    parkDecision: "retire",
    parkReason: "Epic 698 is superseded as an active delivery vehicle.",
    recordId: 698,
    retirementReason: "superseded",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/698",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload._links.status.title, "retired");
  assert.equal(patchPayload._links.customField31.title, "retire");
  assert.equal(patchPayload._links.customField34.title, "superseded");
  assert.equal(Object.hasOwn(patchPayload, "customField39"), false);
  assert.equal(result.workItem.status, "retired");
  assert.equal(result.changesApplied.iteration, undefined);
});

test("manageDeliveryParking resumes an inactive work item and clears parking fields", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/66"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "retired" },
                type: { title: "Task" },
                customField31: { title: "retire" },
                customField34: { title: "superseded" },
              },
              customField32: "Superseded by the broker-owned route.",
              customField33: "2026-05-01",
              description: {
                raw: [
                  "## Purpose",
                  "",
                  "Move delivery parking and resume behind a broker-owned internal API.",
                ].join("\n"),
              },
              id: 66,
              lockVersion: 4,
              subject: "Enabler: Brokerize delivery parking and resume",
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/66/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/10", title: "ready" },
                        { href: "/api/v3/statuses/11", title: "parked" },
                        { href: "/api/v3/statuses/12", title: "retired" },
                      ],
                    },
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "defer" },
                        { href: "/api/v3/custom_options/2", title: "retire" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Parking Decision",
                  },
                  customField32: {
                    fieldFormat: "string",
                    name: "Parking Reason",
                  },
                  customField33: {
                    fieldFormat: "date",
                    name: "Parking Review Date",
                  },
                  customField34: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3", title: "superseded" },
                        { href: "/api/v3/custom_options/4", title: "duplicate" },
                      ],
                    },
                    fieldFormat: "list",
                    location: "_links",
                    name: "Retirement Reason",
                  },
                  customField41: { fieldFormat: "string", name: "Blocker Statement" },
                  customField42: { fieldFormat: "string", name: "Blocker Impact" },
                  customField43: { fieldFormat: "string", name: "Blocker Owner" },
                  customField44: { fieldFormat: "date", name: "Blocker Discovered On" },
                  customField45: { fieldFormat: "string", name: "Blocker Decision Path" },
                  customField46: { fieldFormat: "string", name: "Blocker Justification" },
                  customField47: { fieldFormat: "string", name: "Blocker Follow-Up Owner" },
                  customField48: { fieldFormat: "date", name: "Blocker Review Date" },
                },
              },
            }),
        };
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/work_packages/66"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "ready" },
                type: { title: "Task" },
                customField31: { title: null },
                customField34: { title: null },
              },
              customField32: null,
              customField33: null,
              id: 66,
              subject: "Enabler: Brokerize delivery parking and resume",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryParking({
    action: "resume",
    recordId: 66,
    resumeStatus: "ready",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/66",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload._links.status.title, "ready");
  assert.deepEqual(patchPayload._links.customField31, { href: null, title: null });
  assert.equal(patchPayload.customField32, null);
  assert.equal(patchPayload.customField33, null);
  assert.deepEqual(patchPayload._links.customField34, { href: null, title: null });
  assert.equal(result.actionApplied, "resume");
  assert.equal(result.parking.decision, null);
  assert.equal(result.parking.reason, null);
  assert.equal(result.parking.review_date, null);
  assert.equal(result.parking.retirement_reason, null);
  assert.equal(result.workItem.status, "ready");
});

test("manageDeliveryDependency updates an existing relation and removes duplicate links", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/70"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "new" },
                type: { title: "Task" },
              },
              id: 70,
              lockVersion: 6,
              subject: "Enabler: Brokerize delivery plan apply and reconciliation",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/67"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              id: 67,
              lockVersion: 1,
              subject: "Enabler: Brokerize delivery initiative governance update",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Productize governed local-agent platform",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 61,
                    subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "Task" },
                    },
                    id: 67,
                    subject: "Enabler: Brokerize delivery initiative governance update",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "new" },
                      type: { title: "Task" },
                    },
                    id: 70,
                    subject: "Enabler: Brokerize delivery plan apply and reconciliation",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        const filters = JSON.parse(parsedUrl.searchParams.get("filters") ?? "[]");
        const involvedId = filters[0]?.involved?.values?.[0] ?? null;

        if (involvedId === "70") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 2,
                offset: 1,
                pageSize: 100,
                total: 2,
                _embedded: {
                  elements: [
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/67" },
                        to: { href: "/api/v3/work_packages/70" },
                      },
                      description: "Old dependency description.",
                      id: 12,
                      lag: 1,
                      relationType: "follows",
                    },
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/67" },
                        to: { href: "/api/v3/work_packages/70" },
                      },
                      description: "Duplicate dependency row.",
                      id: 13,
                      lag: 1,
                      relationType: "follows",
                    },
                  ],
                },
              }),
          };
        }
      }

      if (
        options.method === "PATCH" &&
        parsedUrl.pathname === "/api/v3/relations/12"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                from: { href: "/api/v3/work_packages/67" },
                to: { href: "/api/v3/work_packages/70" },
              },
              description: "Dependency proof through the broker route.",
              id: 12,
              lag: 2,
              relationType: "follows",
            }),
        };
      }

      if (
        options.method === "DELETE" &&
        parsedUrl.pathname === "/api/v3/relations/13"
      ) {
        return {
          ok: true,
          status: 204,
          text: async () => "",
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryDependency({
    action: "set",
    dependsOnRecordId: 67,
    description: "Dependency proof through the broker route.",
    lag: 2,
    recordId: 70,
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/relations/12",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.lag, 2);
  assert.equal(patchPayload.description, "Dependency proof through the broker route.");
  assert.equal(result.actionApplied, "set");
  assert.equal(result.created, false);
  assert.equal(result.updated, true);
  assert.deepEqual(result.removedDuplicateRelationIds, [13]);
  assert.equal(result.relation.depends_on.id, 67);
  assert.equal(result.relation.target.id, 70);
});

test("manageDeliveryDependency creates a predecessor-scoped relation for a new dependency", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/70"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "new" },
                type: { title: "Task" },
              },
              id: 70,
              lockVersion: 6,
              subject: "Enabler: Brokerize delivery plan apply and reconciliation",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/67"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              id: 67,
              lockVersion: 1,
              subject: "Enabler: Brokerize delivery initiative governance update",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Productize governed local-agent platform",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 61,
                    subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "Task" },
                    },
                    id: 67,
                    subject: "Enabler: Brokerize delivery initiative governance update",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "new" },
                      type: { title: "Task" },
                    },
                    id: 70,
                    subject: "Enabler: Brokerize delivery plan apply and reconciliation",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
              _embedded: {
                elements: [],
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/67/relations"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                from: { href: "/api/v3/work_packages/67" },
                to: { href: "/api/v3/work_packages/70" },
              },
              description: "Dependency proof through the broker route.",
              id: 14,
              lag: 3,
              relationType: "follows",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryDependency({
    action: "set",
    dependsOnRecordId: 67,
    description: "Dependency proof through the broker route.",
    lag: 3,
    recordId: 70,
  });

  const createCall = calls.find(
    (call) =>
      call.options.method === "POST" &&
      new URL(call.url).pathname === "/api/v3/work_packages/67/relations",
  );
  assert.ok(createCall);
  assert.deepEqual(JSON.parse(createCall.options.body), {
    _links: {
      to: {
        href: "/api/v3/work_packages/70",
      },
    },
    description: "Dependency proof through the broker route.",
    lag: 3,
    type: "follows",
  });
  assert.equal(result.actionApplied, "set");
  assert.equal(result.created, true);
  assert.equal(result.updated, false);
  assert.equal(result.relation.depends_on.id, 67);
  assert.equal(result.relation.target.id, 70);
});

test("manageDeliveryDependency clears all matching dependency relations", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/70"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "new" },
                type: { title: "Task" },
              },
              id: 70,
              lockVersion: 6,
              subject: "Enabler: Brokerize delivery plan apply and reconciliation",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/67"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              id: 67,
              lockVersion: 1,
              subject: "Enabler: Brokerize delivery initiative governance update",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Productize governed local-agent platform",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 61,
                    subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "Task" },
                    },
                    id: 67,
                    subject: "Enabler: Brokerize delivery initiative governance update",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "new" },
                      type: { title: "Task" },
                    },
                    id: 70,
                    subject: "Enabler: Brokerize delivery plan apply and reconciliation",
                  },
                ],
              },
              count: 4,
              offset: 1,
              pageSize: 100,
              total: 4,
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        const filters = JSON.parse(parsedUrl.searchParams.get("filters") ?? "[]");
        const involvedId = filters[0]?.involved?.values?.[0] ?? null;

        if (involvedId === "70") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                count: 1,
                offset: 1,
                pageSize: 100,
                total: 1,
                _embedded: {
                  elements: [
                    {
                      _links: {
                        from: { href: "/api/v3/work_packages/67" },
                        to: { href: "/api/v3/work_packages/70" },
                      },
                      description: "Dependency proof through the broker route.",
                      id: 12,
                      lag: 2,
                      relationType: "follows",
                    },
                  ],
                },
              }),
          };
        }
      }

      if (
        options.method === "DELETE" &&
        parsedUrl.pathname === "/api/v3/relations/12"
      ) {
        return {
          ok: true,
          status: 204,
          text: async () => "",
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.manageDeliveryDependency({
    action: "clear",
    dependsOnRecordId: 67,
    recordId: 70,
  });

  assert.equal(result.actionApplied, "clear");
  assert.equal(result.removedCount, 1);
  assert.deepEqual(result.removedRelationIds, [12]);
  assert.equal(result.relation.depends_on.id, 67);
  assert.equal(result.relation.target.id, 70);
});

test("moveDeliveryWorkItem rejects cross-initiative moves", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/63"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "ready" },
                type: { title: "User story" },
              },
              id: 63,
              lockVersion: 4,
              subject: "Enabler: Brokerize delivery work-item move",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/95"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/90" },
                status: { title: "ready" },
                type: { title: "Feature" },
              },
              customField14: "PI-2026-03",
              id: 95,
              lockVersion: 1,
              subject: "Enabler: Different initiative feature",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: { status: { title: "in-progress" }, type: { title: "Epic" } },
                    id: 38,
                    subject: "Initiative A",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 61,
                    subject: "Feature A",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    id: 63,
                    subject: "Task A",
                  },
                  {
                    _links: { status: { title: "in-progress" }, type: { title: "Epic" } },
                    id: 90,
                    subject: "Initiative B",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/90" },
                      status: { title: "ready" },
                      type: { title: "Feature" },
                    },
                    customField14: "PI-2026-03",
                    id: 95,
                    subject: "Feature B",
                  },
                ],
              },
              count: 5,
              offset: 1,
              pageSize: 100,
              total: 5,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.moveDeliveryWorkItem({
        newParentRecordId: 95,
        recordId: 63,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "cross_initiative_move_not_allowed",
  );
});

test("architecture projection cannot replace a new predecessor after a write conflict", async () => {
  function candidate(character, predecessor) {
    const digest = character.repeat(64);
    return {
      artifact: { digest: `sha256:${digest}`, uri: `wgcf://artifacts/delivery-art/sha256/${digest}` },
      artifactId: "architecture-packet:delivery-38-v1",
      artifactStatus: "architecture-ready",
      artifactType: "delivery_art_architecture_packet",
      custodyReceipt: {
        digest: `sha256:${"f".repeat(64)}`,
        uri: `wgcf://receipts/artifact-custody/receipt-${"f".repeat(64)}.json`,
      },
      expectedCurrentReference: predecessor,
      recordId: 38,
    };
  }
  const first = candidate("a", null);
  const competing = candidate("c", first.artifact);
  let description = "";
  let lockVersion = 1;
  let competingWrite = false;
  let patches = 0;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (_url, options) => {
      if (options.method === "GET") return Response.json({ lockVersion, description: { raw: description } });
      if (options.method === "POST") return Response.json({ _embedded: { schema: { description: { writable: true } } } });
      assert.equal(options.method, "PATCH");
      patches++;
      const payload = JSON.parse(options.body);
      assert.equal(payload.lockVersion, lockVersion++);
      if (competingWrite) {
        competingWrite = false;
        description = payload.description.raw.replaceAll("b".repeat(64), "c".repeat(64));
        return Response.json({ errorIdentifier: "urn:openproject-org:api:v3:errors:UpdateConflict" }, { status: 409 });
      }
      description = payload.description.raw;
      return Response.json({ lockVersion, description: { raw: description } });
    },
  });

  await client.projectDeliveryArtReference(first);
  competingWrite = true;
  await assert.rejects(() => client.projectDeliveryArtReference(candidate("b", first.artifact)), {
    errorClass: "update_conflict", details: "delivery_art_architecture_predecessor_changed",
  });
  assert.equal(patches, 2);
  const replay = await client.projectDeliveryArtReference(competing);
  assert.equal(replay.replayed, true);
  await assert.rejects(() => client.projectDeliveryArtReference(first), {
    details: "delivery_art_architecture_predecessor_changed",
  });
  assert.equal(patches, 2);
});

test("updateDeliveryInitiative writes the top-level Epic target PI and initiative fields", async () => {
  const calls = [];
  const artifactNote = [
    "- 2026-04-21T00:00:00.000Z delivery-art: Delivery ART evidence reference",
    "- artifact type: delivery_art_work_start_record",
    "- artifact id: work-start:delivery-38:accepted",
    "- artifact status: implementation-ready",
    `- artifact ref: wgcf://artifacts/delivery-art/sha256/${"a".repeat(64)}`,
    `- artifact digest: sha256:${"a".repeat(64)}`,
    `- custody receipt ref: wgcf://receipts/artifact-custody/receipt-${"b".repeat(64)}.json`,
    `- custody receipt digest: sha256:${"b".repeat(64)}`,
  ].join("\n");
  const originalDescription = `Old initiative description.\n\n## Operator work notes\n\n${artifactNote}`;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "delivery-art-operator-surfaces" },
                customField32: { title: "architecture-anchor" },
                status: { title: "new" },
                type: { title: "Epic" },
              },
              customField13: "Initiating",
              customField14: "PI-2026-01",
              customField31: "delivery-art-operator-surfaces",
              customField32: "architecture-anchor",
              description: {
                raw: originalDescription,
              },
              id: 38,
              lockVersion: 7,
              subject: "Brokerize delivery initiative governance update",
              updatedAt: "2026-04-22T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/38/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  subject: {type:"String",required:true,writable:true},
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Initiating" },
                        { href: "/api/v3/custom_options/2", title: "Implementing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField21: { fieldFormat: "string", name: "Sponsor" },
                  customField22: { fieldFormat: "text", name: "Business Objective" },
                  customField23: { fieldFormat: "text", name: "Success Criteria" },
                  customField24: { fieldFormat: "text", name: "System Demo Evidence" },
                  customField25: { fieldFormat: "text", name: "Inspect & Adapt Actions" },
                  customField26: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3", title: "Architecture" },
                      ],
                    },
                    location: "_links",
                    name: "NFR Category",
                    writable: true,
                  },
                  customField27: {
                    fieldFormat: "string",
                    name: "Owner Repo",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                        {
                          href: "/api/v3/custom_options/33",
                          title: "control-hardening",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  assignee: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/6",
                          title: "Platform Engineering",
                        },
                      ],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/6",
                          title: "Platform Engineering",
                        },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Platform Engineering" },
                customField31: { title: "delivery-art-operator-surfaces" },
                customField32: { title: "architecture-anchor" },
                responsible: { title: "Platform Engineering" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: { title: "Implementing" },
              customField14: "PI-2026-02",
              customField27: "platform-engineering",
              customField31: "delivery-art-operator-surfaces",
              customField32: "architecture-anchor",
              description: {
                raw: "Top-level delivery initiative.",
              },
              id: 38,
              lockVersion: 8,
              subject: "Brokerize delivery initiative governance update",
              updatedAt: "2026-04-22T01:00:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryInitiative({
    assigneeLogin: "Platform Engineering",
    businessObjective: "Clarify the brokered delivery governance boundary.",
    description: "Top-level delivery initiative.",
    nfrCategory: "Architecture",
    ownerRepo: "platform-engineering",
    pm2Phase: "Implementing",
    recordId: 38,
    responsibleLogin: "Platform Engineering",
    sponsor: "OpenClaw",
    status: "in-progress",
    subject: "Reviewed updated initiative title",
    successCriteria: "Keep the initiative fields initiative-only.",
    targetPi: "PI-2026-02",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/38",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.subject,"Reviewed updated initiative title");
  assert.equal(patchPayload.customField14, "PI-2026-02");
  assert.equal(patchPayload.customField27, "platform-engineering");
  assert.equal(patchPayload._links.assignee.title, "Platform Engineering");
  assert.equal(patchPayload._links.responsible.title, "Platform Engineering");
  assert.equal(patchPayload._links.status.title, "in-progress");
  assert.equal(result.deliveryInitiative.assignee_login, "Platform Engineering");
  assert.equal(result.deliveryInitiative.owner_repo, "platform-engineering");
  assert.equal(result.deliveryInitiative.responsible_login, "Platform Engineering");
  assert.equal(result.deliveryInitiative.targetPi, "PI-2026-02");
  assert.equal(result.changesApplied.target_pi.to, "PI-2026-02");
  assert.equal(result.changesApplied.ownerRepo.to, "platform-engineering");
  assert.deepEqual(
    currentDeliveryArtReferenceFromDescription(patchPayload.description.raw, "delivery_art_work_start_record"),
    currentDeliveryArtReferenceFromDescription(originalDescription, "delivery_art_work_start_record"),
  );
  assert.ok(patchPayload.description.raw.includes(artifactNote), "Original evidence projection time and bytes survive narrative/context replacement");
  const patchCount = calls.filter(call => call.options.method === "PATCH").length;
  await assert.rejects(client.updateDeliveryInitiative({ recordId: 38,
    description: `Changed narrative\n\n## Operator work notes\n\n${artifactNote.replaceAll("a".repeat(64), "c".repeat(64))}`,
  }), error => error instanceof OpenProjectError && error.details === "delivery_art_description_reference_changed");
  assert.equal(calls.filter(call => call.options.method === "PATCH").length, patchCount);
});

test("initiative title revision denies absent/read-only subject forms and blank input before PATCH", async () => {
  for(const scenario of ["missing","read-only","blank"]){
    const methods=[];
    const client=createOpenProjectClient({config,fetchImpl:async(_url,options)=>{
      methods.push(options.method);
      const value=options.method==="GET"?{id:38,lockVersion:1,subject:"Existing initiative",description:{raw:""},_links:{type:{title:"Epic"},status:{title:"new"}}}:{_embedded:{schema:scenario==="missing"?{}:{subject:{type:"String",writable:scenario!=="read-only"}}}};
      assert.notEqual(options.method,"PATCH");return {ok:true,status:200,text:async()=>JSON.stringify(value)};
    }});
    await assert.rejects(client.updateDeliveryInitiative({recordId:38,subject:scenario==="blank"?" ":"Updated title"}),e=>e instanceof OpenProjectError&&e.details===(scenario==="blank"?"initiative_subject_required":"initiative_subject_read_only"));
    assert.deepEqual(methods,["GET","POST"]);
  }
});

test("updateDeliveryInitiative validates external lineage refs against portfolio scope", async () => {
  const calls = [];
  const initiativeFamily = "product-prototype-delivery";
  const architectureAnchorRef = "openproject://work_packages/880";
  const requiredUpstreamRef = "openproject://work_packages/886";
  const description = syncExecutionContextSection(
    "## What This Initiative Achieves\n\nComplete routine Console operation.",
    {
      architectureAnchorRef,
      initiativeFamily,
      lineageRole: "bounded-activation",
      ownerRepo: "governance-operations-console",
      requiredUpstreamRef,
    },
  );
  const fieldSchema = {
    customField13: { location: "payload", name: "PM² Phase", type: "String", writable: true },
    customField14: { location: "payload", name: "Target PI", type: "String", writable: true },
    customField27: { location: "payload", name: "Owner Repo", type: "String", writable: true },
    customField31: { location: "payload", name: "Initiative Family", type: "String", writable: true },
    customField32: { location: "payload", name: "Lineage Role", type: "String", writable: true },
    customField33: { location: "payload", name: "Architecture Anchor Ref", type: "String", writable: true },
    customField34: { location: "payload", name: "Required Upstream Ref", type: "String", writable: true },
  };
  const rootPayload = {
    _links: {
      status: { title: "new" },
      type: { title: "Epic" },
    },
    customField13: "Planning",
    customField14: "PI-2026-04",
    customField27: "governance-operations-console",
    customField31: initiativeFamily,
    customField32: "bounded-activation",
    customField33: architectureAnchorRef,
    customField34: requiredUpstreamRef,
    description: { raw: description },
    id: 1203,
    lockVersion: 12,
    subject: "Complete Governance Console routine operating paths",
  };
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/1203") {
        return { ok: true, status: 200, text: async () => JSON.stringify(rootPayload) };
      }
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/880") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            _links: { status: { title: "done" }, type: { title: "Epic" } },
            customField31: initiativeFamily,
            id: 880,
            lockVersion: 8,
            subject: "Governance Console architecture anchor",
          }),
        };
      }
      if (
        options.method === "POST" &&
        ["/api/v3/work_packages/880/form", "/api/v3/work_packages/1203/form"].includes(
          parsedUrl.pathname,
        )
      ) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _embedded: { schema: fieldSchema } }),
        };
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _embedded: { schema: fieldSchema } }),
        };
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        assert.equal(parsedUrl.searchParams.get("filters"), "[]");
        const elements = [
          {
            _links: { status: { title: "done" }, type: { title: "Epic" } },
            customField31: initiativeFamily,
            id: 880,
            subject: "Governance Console architecture anchor",
          },
          {
            _links: {
              parent: { href: "/api/v3/work_packages/880" },
              status: { title: "done" },
              type: { title: "User story" },
            },
            id: 886,
            subject: "Required upstream operating boundary",
          },
          rootPayload,
        ];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            _embedded: { elements },
            count: elements.length,
            offset: 1,
            pageSize: 100,
            total: elements.length,
          }),
        };
      }
      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            _embedded: { elements: [] },
            count: 0,
            offset: 1,
            pageSize: 100,
            total: 0,
          }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryInitiative({ recordId: 1203 });

  assert.equal(result.deliveryInitiative.architectureAnchorRef, architectureAnchorRef);
  assert.equal(result.deliveryInitiative.requiredUpstreamRef, requiredUpstreamRef);
  assert.equal(
    calls.filter(({ options, url }) =>
      options.method === "GET" &&
      new URL(url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages")
      .length,
    1,
  );
});

test("updateDeliveryInitiative allows assignment-only updates when optional initiative fields are absent", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/263") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "delivery-art-governance-foundations" },
                customField32: { title: "architecture-anchor" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField31: "delivery-art-governance-foundations",
              customField32: "architecture-anchor",
              description: {
                raw: "Top-level ART taxonomy epic.",
              },
              id: 263,
              lockVersion: 4,
              subject: "Establish machine-readable SAFe-aligned ART taxonomy and fail-closed type governance",
              updatedAt: "2026-04-24T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/263/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-governance-foundations",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  assignee: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/6",
                          title: "Platform Engineering",
                        },
                      ],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/users/6",
                          title: "Platform Engineering",
                        },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/263") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                assignee: { title: "Platform Engineering" },
                customField31: { title: "delivery-art-governance-foundations" },
                customField32: { title: "architecture-anchor" },
                responsible: { title: "Platform Engineering" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField31: "delivery-art-governance-foundations",
              customField32: "architecture-anchor",
              description: {
                raw: "Top-level ART taxonomy epic.",
              },
              id: 263,
              lockVersion: 5,
              subject:
                "Establish machine-readable SAFe-aligned ART taxonomy and fail-closed type governance",
              updatedAt: "2026-04-24T00:05:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryInitiative({
    assigneeLogin: "Platform Engineering",
    recordId: 263,
    responsibleLogin: "Platform Engineering",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/263",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload._links.assignee.title, "Platform Engineering");
  assert.equal(patchPayload._links.responsible.title, "Platform Engineering");
  assert.equal(result.deliveryInitiative.assignee_login, "Platform Engineering");
  assert.equal(result.deliveryInitiative.responsible_login, "Platform Engineering");
});

test("updateDeliveryInitiative rejects PM² Closing without system demo and clean execution state", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "delivery-art-operator-surfaces" },
                customField32: { title: "architecture-anchor" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: "Executing",
              customField31: "delivery-art-operator-surfaces",
              customField32: "architecture-anchor",
              description: {
                raw: "## What This Initiative Achieves\n\nGovern the initiative closeout path.",
              },
              id: 38,
              lockVersion: 7,
              subject: "Govern PM² initiative review and closing workflow",
              updatedAt: "2026-04-25T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/38/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      customField31: { title: "delivery-art-operator-surfaces" },
                      customField32: { title: "architecture-anchor" },
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    customField13: "Executing",
                    customField24: "",
                    customField25: "",
                    customField31: "delivery-art-operator-surfaces",
                    customField32: "architecture-anchor",
                    description: {
                      raw: "## What This Initiative Achieves\n\nGovern the initiative closeout path.",
                    },
                    id: 38,
                    subject: "Govern PM² initiative review and closing workflow",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Task" },
                    },
                    description: {
                      raw: "## What This Achieves\n\nFinish the remaining closeout task.",
                    },
                    id: 39,
                    subject: "Task: Finish the remaining closeout task",
                  },
                ],
              },
              count: 2,
              offset: 1,
              pageSize: 100,
              total: 2,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  type: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/types/1", title: "Feature" },
                        { href: "/api/v3/types/2", title: "Milestone" },
                        { href: "/api/v3/types/3", title: "PI Objective" },
                        { href: "/api/v3/types/4", title: "Risk" },
                        { href: "/api/v3/types/5", title: "User story" },
                        { href: "/api/v3/types/6", title: "Defect" },
                        { href: "/api/v3/types/7", title: "Task" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/relations"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryInitiative({
        pm2Phase: "Closing",
        recordId: 38,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "initiative_closing_transition_blocked",
  );
});

test("updateDeliveryInitiative rejects done when inspect-and-adapt and Closing are missing", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "delivery-art-operator-surfaces" },
                customField32: { title: "architecture-anchor" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: "Executing",
              customField24: "### 2026-04-25\n- Outcome: PASS\n- Summary: Demo recorded\n- Evidence: Demo proof",
              customField31: "delivery-art-operator-surfaces",
              customField32: "architecture-anchor",
              description: {
                raw: "## What This Initiative Achieves\n\nGovern the initiative closeout path.",
              },
              id: 38,
              lockVersion: 7,
              subject: "Govern PM² initiative review and closing workflow",
              updatedAt: "2026-04-25T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/38/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "in-progress" },
                        { href: "/api/v3/statuses/2", title: "done" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      customField31: { title: "delivery-art-operator-surfaces" },
                      customField32: { title: "architecture-anchor" },
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    customField13: "Executing",
                    customField24: "### 2026-04-25\n- Outcome: PASS\n- Summary: Demo recorded\n- Evidence: Demo proof",
                    customField25: "",
                    customField31: "delivery-art-operator-surfaces",
                    customField32: "architecture-anchor",
                    description: {
                      raw: "## What This Initiative Achieves\n\nGovern the initiative closeout path.",
                    },
                    id: 38,
                    subject: "Govern PM² initiative review and closing workflow",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  type: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/types/1", title: "Feature" },
                        { href: "/api/v3/types/2", title: "Milestone" },
                        { href: "/api/v3/types/3", title: "PI Objective" },
                        { href: "/api/v3/types/4", title: "Risk" },
                        { href: "/api/v3/types/5", title: "User story" },
                        { href: "/api/v3/types/6", title: "Defect" },
                        { href: "/api/v3/types/7", title: "Task" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/relations"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryInitiative({
        recordId: 38,
        status: "done",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "initiative_done_transition_blocked",
  );
});

test("updateDeliveryInitiative rejects retired when open descendants remain", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "delivery-art-operator-surfaces" },
                customField32: { title: "architecture-anchor" },
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: "Executing",
              customField24: "",
              customField25: "",
              customField31: "delivery-art-operator-surfaces",
              customField32: "architecture-anchor",
              description: {
                raw: "## What This Initiative Achieves\n\nRetire the initiative only after the subtree is terminal.",
              },
              id: 38,
              lockVersion: 7,
              subject: "Govern PM² initiative review and closing workflow",
              updatedAt: "2026-04-25T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/38/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "in-progress" },
                        { href: "/api/v3/statuses/3", title: "retired" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      customField31: { title: "delivery-art-operator-surfaces" },
                      customField32: { title: "architecture-anchor" },
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    customField13: "Executing",
                    customField24: "",
                    customField25: "",
                    customField31: "delivery-art-operator-surfaces",
                    customField32: "architecture-anchor",
                    description: {
                      raw: "## What This Initiative Achieves\n\nRetire the initiative only after the subtree is terminal.",
                    },
                    id: 38,
                    subject: "Govern PM² initiative review and closing workflow",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    description: {
                      raw: "## What This Achieves\n\nThis child story is still open.",
                    },
                    id: 40,
                    subject: "User story: Open child still active",
                  },
                ],
              },
              count: 2,
              offset: 1,
              pageSize: 100,
              total: 2,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Executing" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "delivery-art-operator-surfaces",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "architecture-anchor",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  type: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/types/1", title: "Feature" },
                        { href: "/api/v3/types/2", title: "Milestone" },
                        { href: "/api/v3/types/3", title: "PI Objective" },
                        { href: "/api/v3/types/4", title: "Risk" },
                        { href: "/api/v3/types/5", title: "User story" },
                        { href: "/api/v3/types/6", title: "Defect" },
                        { href: "/api/v3/types/7", title: "Task" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryInitiative({
        recordId: 38,
        status: "retired",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "initiative_retired_transition_blocked",
  );
});

test("updateDeliveryInitiative clears PM² phase when retiring an initiative", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/220") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField13: { title: "Initiating" },
                customField31: { title: "devint-smoke" },
                customField32: { title: "operational-smoke" },
                status: { title: "retired" },
                type: { title: "Epic" },
              },
              customField13: "Initiating",
              customField14: "PI-2026-02",
              customField24: "",
              customField25: "",
              customField31: "devint-smoke",
              customField32: "operational-smoke",
              description: {
                raw: "## Scope Boundaries\n\nLegacy smoke artifact.\n\n## Execution Context\n\n- Owner repo: `platform-engineering`",
              },
              id: 220,
              lockVersion: 4,
              subject: "Accepted idea delivery devint smoke",
              updatedAt: "2026-04-25T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/220/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Initiating" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "devint-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "operational-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "retired" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      customField13: { title: "Initiating" },
                      customField31: { title: "devint-smoke" },
                      customField32: { title: "operational-smoke" },
                      status: { title: "retired" },
                      type: { title: "Epic" },
                    },
                    customField13: "Initiating",
                    customField24: "",
                    customField25: "",
                    customField31: "devint-smoke",
                    customField32: "operational-smoke",
                    description: {
                      raw: "## Scope Boundaries\n\nLegacy smoke artifact.\n\n## Execution Context\n\n- Owner repo: `platform-engineering`",
                    },
                    id: 220,
                    subject: "Accepted idea delivery devint smoke",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Initiating" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "devint-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "operational-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  type: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/types/1", title: "Feature" },
                        { href: "/api/v3/types/2", title: "Milestone" },
                        { href: "/api/v3/types/3", title: "PI Objective" },
                        { href: "/api/v3/types/4", title: "Risk" },
                        { href: "/api/v3/types/5", title: "User story" },
                        { href: "/api/v3/types/6", title: "Defect" },
                        { href: "/api/v3/types/7", title: "Task" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: { elements: [] },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/220") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                customField31: { title: "devint-smoke" },
                customField32: { title: "operational-smoke" },
                status: { title: "retired" },
                type: { title: "Epic" },
              },
              customField13: null,
              customField14: null,
              customField24: "",
              customField25: "",
              customField31: "devint-smoke",
              customField32: "operational-smoke",
              description: {
                raw: "## Scope Boundaries\n\nLegacy smoke artifact.\n\n## Execution Context\n\n- Owner repo: `platform-engineering`",
              },
              id: 220,
              lockVersion: 5,
              subject: "Accepted idea delivery devint smoke",
              updatedAt: "2026-04-25T00:05:00Z",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.updateDeliveryInitiative({
    recordId: 220,
    status: "retired",
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/220",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.deepEqual(patchPayload._links.customField13, { href: null, title: null });
  assert.equal(patchPayload.customField14, null);
  assert.equal(result.deliveryInitiative.pm2Phase, null);
  assert.equal(result.deliveryInitiative.status, "retired");
  assert.equal(result.deliveryInitiative.targetPi, null);
});

test("updateDeliveryInitiative rejects explicit PM² phase when retiring an initiative", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/220") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "retired" },
                type: { title: "Epic" },
              },
              customField13: "Initiating",
              customField24: "",
              customField25: "",
              customField31: "devint-smoke",
              customField32: "operational-smoke",
              description: {
                raw: "## Scope Boundaries\n\nLegacy smoke artifact.\n\n## Execution Context\n\n- Owner repo: `platform-engineering`",
              },
              id: 220,
              lockVersion: 4,
              subject: "Accepted idea delivery devint smoke",
              updatedAt: "2026-04-25T00:00:00Z",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/220/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField13: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1", title: "Initiating" },
                        { href: "/api/v3/custom_options/2", title: "Closing" },
                      ],
                    },
                    location: "_links",
                    name: "PM² Phase",
                    writable: true,
                  },
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    writable: true,
                  },
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    writable: true,
                  },
                  customField31: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/31",
                          title: "devint-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Initiative Family",
                    writable: true,
                  },
                  customField32: {
                    _links: {
                      allowedValues: [
                        {
                          href: "/api/v3/custom_options/32",
                          title: "operational-smoke",
                        },
                      ],
                    },
                    location: "_links",
                    name: "Lineage Role",
                    writable: true,
                  },
                  customField33: {
                    fieldFormat: "string",
                    name: "Architecture Anchor Ref",
                    writable: true,
                  },
                  customField34: {
                    fieldFormat: "string",
                    name: "Required Upstream Ref",
                    writable: true,
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/2", title: "retired" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.updateDeliveryInitiative({
        pm2Phase: "Closing",
        recordId: 220,
        status: "retired",
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "initiative_retired_phase_must_clear",
  );
});

test("recordDeliverySystemDemo writes formattable initiative evidence", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: null,
              id: 277,
              lockVersion: 15,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: {
                format: "markdown",
                raw: "### 2026-04-25\n- Outcome: pass\n- Summary: Demo passed.\n- Evidence: Route proved the workflow.\n- Follow-up: Merge after review.",
              },
              id: 277,
              lockVersion: 16,
              subject: "PM² workflow initiative",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.recordDeliverySystemDemo({
    demoDate: "2026-04-25",
    demoEvidence: "Route proved the workflow.",
    demoFollowUp: "Merge after review.",
    demoOutcome: "pass",
    demoSummary: "Demo passed.",
    recordId: 277,
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/277",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.lockVersion, 15);
  assert.deepEqual(patchPayload.customField24, {
    format: "markdown",
    raw: "### 2026-04-25\n- Outcome: pass\n- Summary: Demo passed.\n- Evidence: Route proved the workflow.\n- Follow-up: Merge after review.",
  });
  assert.equal(result.fieldLength, patchPayload.customField24.raw.length);
});

test("recordDeliverySystemDemo retries one stale lock-version conflict with a refreshed lockVersion", async () => {
  const calls = [];
  let patchAttempts = 0;
  let currentLockVersion = 15;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: null,
              id: 277,
              lockVersion: currentLockVersion,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        patchAttempts += 1;
        const patchPayload = JSON.parse(options.body);
        if (patchAttempts === 1) {
          assert.equal(patchPayload.lockVersion, 15);
          currentLockVersion = 16;
          return {
            ok: false,
            status: 409,
            text: async () =>
              JSON.stringify({
                errorIdentifier: "urn:openproject-org:api:v3:errors:UpdateConflict",
                message: "Could not update the resource because of conflicting modifications.",
              }),
          };
        }

        assert.equal(patchPayload.lockVersion, 16);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: {
                format: "markdown",
                raw: "### 2026-04-25\n- Outcome: pass\n- Summary: Demo passed.\n- Evidence: Route proved the workflow.\n- Follow-up: Merge after review.",
              },
              id: 277,
              lockVersion: 17,
              subject: "PM² workflow initiative",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.recordDeliverySystemDemo({
    demoDate: "2026-04-25",
    demoEvidence: "Route proved the workflow.",
    demoFollowUp: "Merge after review.",
    demoOutcome: "pass",
    demoSummary: "Demo passed.",
    recordId: 277,
  });

  assert.equal(result.fieldLength > 0, true);
  assert.equal(patchAttempts, 2);
});

test("recordDeliverySystemDemo still fails after the bounded stale lock-version retry", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: null,
              id: 277,
              lockVersion: 15,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: false,
          status: 409,
          text: async () =>
            JSON.stringify({
              errorIdentifier: "urn:openproject-org:api:v3:errors:UpdateConflict",
              message: "Could not update the resource because of conflicting modifications.",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.recordDeliverySystemDemo({
        demoDate: "2026-04-25",
        demoEvidence: "Route proved the workflow.",
        demoFollowUp: "Merge after review.",
        demoOutcome: "pass",
        demoSummary: "Demo passed.",
        recordId: 277,
      }),
    (error) =>
      error.errorClass === "update_conflict" &&
      String(error.message).includes("conflicting modifications"),
  );
});

test("recordDeliverySystemDemo suppresses duplicate identical entries", async () => {
  const calls = [];
  const existingEntry = [
    "### 2026-04-25",
    "- Outcome: pass",
    "- Summary: Demo passed.",
    "- Evidence: Route proved the workflow.",
    "- Follow-up: Merge after review.",
  ].join("\n");
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField24: {
                format: "markdown",
                raw: existingEntry,
              },
              id: 277,
              lockVersion: 15,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField24: {
                    fieldFormat: "text",
                    name: "System Demo Evidence",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.recordDeliverySystemDemo({
    demoDate: "2026-04-25",
    demoEvidence: "Route proved the workflow.",
    demoFollowUp: "Merge after review.",
    demoOutcome: "pass",
    demoSummary: "Demo passed.",
    recordId: 277,
  });

  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/277",
    ),
    false,
  );
  assert.equal(result.fieldLength, existingEntry.length);
});

test("recordDeliveryInspectAndAdapt writes formattable initiative evidence", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField25: null,
              id: 277,
              lockVersion: 15,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField25: {
                format: "markdown",
                raw: "### 2026-04-25\n- Summary: Keep the PM² path fail-closed.\n- Action Items:\n1. Use the governed closeout path.\n2. Treat stale retired phases as defects.\n- Follow-up: Merge after review.",
              },
              id: 277,
              lockVersion: 16,
              subject: "PM² workflow initiative",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.recordDeliveryInspectAndAdapt({
    actionItems:
      "1. Use the governed closeout path.\n2. Treat stale retired phases as defects.",
    inspectDate: "2026-04-25",
    inspectFollowUp: "Merge after review.",
    inspectSummary: "Keep the PM² path fail-closed.",
    recordId: 277,
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/277",
  );
  assert.ok(patchCall);
  const patchPayload = JSON.parse(patchCall.options.body);
  assert.equal(patchPayload.lockVersion, 15);
  assert.deepEqual(patchPayload.customField25, {
    format: "markdown",
    raw: "### 2026-04-25\n- Summary: Keep the PM² path fail-closed.\n- Action Items:\n1. Use the governed closeout path.\n2. Treat stale retired phases as defects.\n- Follow-up: Merge after review.",
  });
  assert.equal(result.fieldLength, patchPayload.customField25.raw.length);
});

test("recordDeliveryInspectAndAdapt suppresses duplicate identical entries", async () => {
  const calls = [];
  const existingEntry = [
    "### 2026-04-25",
    "- Summary: Keep the PM² path fail-closed.",
    "- Action Items:",
    "1. Use the governed closeout path.",
    "2. Treat stale retired phases as defects.",
    "- Follow-up: Merge after review.",
  ].join("\n");
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/277") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField25: {
                format: "markdown",
                raw: existingEntry,
              },
              id: 277,
              lockVersion: 15,
              subject: "PM² workflow initiative",
            }),
        };
      }

      if (options.method === "POST" && parsedUrl.pathname === "/api/v3/work_packages/277/form") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField25: {
                    fieldFormat: "text",
                    name: "Inspect & Adapt Actions",
                    type: "Formattable",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.recordDeliveryInspectAndAdapt({
    actionItems:
      "1. Use the governed closeout path.\n2. Treat stale retired phases as defects.",
    inspectDate: "2026-04-25",
    inspectFollowUp: "Merge after review.",
    inspectSummary: "Keep the PM² path fail-closed.",
    recordId: 277,
  });

  assert.equal(
    calls.some(
      ({ url, options }) =>
        options.method === "PATCH" && new URL(url).pathname === "/api/v3/work_packages/277",
    ),
    false,
  );
  assert.equal(result.fieldLength, existingEntry.length);
});

test("Prototype Delivery target methods preserve marker descriptions and owner custody", async () => {
  const calls = [];
  const jsonResponse = (payload, status = 200) => ({
    ok: true,
    status,
    text: async () => JSON.stringify(payload),
  });
  const schema = {
    _embedded: {
      schema: {
        customField13: {
          _links: {
            allowedValues: [
              { href: "/api/v3/custom_options/30", title: "Initiating" },
            ],
          },
          name: "PM² Phase",
        },
        customField31: {
          fieldFormat: "string",
          name: "Owner Repo",
          writable: true,
        },
      },
    },
  };
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ options, url });
      const parsedUrl = new URL(url);
      if (
        options.method === "GET" &&
        parsedUrl.pathname ===
          "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return jsonResponse({
          count: 1,
          offset: 1,
          pageSize: 100,
          total: 1,
          _embedded: {
            elements: [
              {
                id: 901,
                lockVersion: 4,
                subject: "Existing Prototype target",
                description: { raw: "existing marker description" },
                customField31: "workspace-prototype-studio",
                _links: {
                  status: { title: "new" },
                  type: { title: "Epic" },
                },
              },
            ],
          },
        });
      }
      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/work_packages/901"
      ) {
        return jsonResponse({
          id: 901,
          lockVersion: 4,
          subject: "Existing Prototype target",
          description: { raw: "existing marker description" },
          customField31: "workspace-prototype-studio",
          _links: {
            status: { title: "new" },
            type: { title: "Epic" },
          },
        });
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/901/form"
      ) {
        return jsonResponse(schema);
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname ===
          "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return jsonResponse(schema);
      }
      if (
        options.method === "POST" &&
        parsedUrl.pathname ===
          "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const body = JSON.parse(options.body);
        return jsonResponse({
          ...body,
          customField31: body.customField31,
          id: 902,
          lockVersion: 1,
          _links: {
            ...body._links,
            status: { title: "new" },
            type: { title: "Epic" },
          },
        }, 201);
      }
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const targets = await client.listPrototypeDeliveryApplicationTargets();
  const target = await client.getPrototypeDeliveryApplicationTarget({ recordId: 901 });
  const created = await client.createPrototypeDeliveryApplicationTarget({
    description: "new marker description",
    ownerRepo: "workspace-prototype-studio",
    title: "New Prototype target",
  });

  assert.deepEqual(targets, [
    {
      description: "existing marker description",
      originIdeaRef: null,
      ownerRepo: "workspace-prototype-studio",
      recordId: 901,
      recordRef: "openproject://work_packages/901",
      recordVersion: 4,
      status: "new",
      title: "Existing Prototype target",
    },
  ]);
  const collection = calls.find(({options, url}) => options.method === "GET" && new URL(url).pathname.endsWith("/projects/workspace-delivery-art/work_packages"));
  assert.deepEqual(JSON.parse(new URL(collection.url).searchParams.get("filters")),
    [{type:{operator:"=",values:[String(config.deliveryTopLevelTypeId)]}}]);
  assert.deepEqual(target, targets[0]);
  assert.equal(created.recordRef, "openproject://work_packages/902");
  assert.equal(created.recordVersion, 1);
  assert.equal(created.ownerRepo, "workspace-prototype-studio");
  const createCall = calls.find(
    ({ options, url }) =>
      options.method === "POST" &&
      new URL(url).pathname ===
        "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  const createBody = JSON.parse(createCall.options.body);
  assert.equal(createBody.description.raw, "new marker description");
  assert.equal(createBody.customField31, "workspace-prototype-studio");
  assert.deepEqual(createBody._links.customField13, {
    href: "/api/v3/custom_options/30",
    title: "Initiating",
  });
});

test("applyDeliveryPlan rejects PI-committed initiative scope without a PI Objective", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/251") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "planning" },
                type: { title: "Epic" },
              },
              id: 251,
              lockVersion: 9,
              subject: "Activate bounded governed AI runtime assist",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "planning" },
                      type: { title: "Epic" },
                    },
                    id: 251,
                    subject: "Activate bounded governed AI runtime assist",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.applyDeliveryPlan({
        plan: {
          items: [
            {
              children: [
                {
                  executionClassification: "Enabler",
                  iteration: "PI-2026-03 / Iteration 1",
                  subject: "Enabler: Define the operator approval controls",
                  target_pi: "PI-2026-03",
                  type: "User story",
                },
              ],
              executionClassification: "Enabler",
              iteration: "PI-2026-03 / Iteration 1",
              subject: "Enabler: Define the invocation and caller-control path",
              target_pi: "PI-2026-03",
              type: "Feature",
            },
          ],
          schema_version: 1,
        },
        recordId: 251,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "plan_initiative_missing_pi_objective" &&
      /PI Objective/.test(error.message),
  );
});

test("applyDeliveryPlan rejects a PI-committed feature without a leaf front", async () => {
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/251") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "planning" },
                type: { title: "Epic" },
              },
              id: 251,
              lockVersion: 9,
              subject: "Activate bounded governed AI runtime assist",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "planning" },
                      type: { title: "Epic" },
                    },
                    id: 251,
                    subject: "Activate bounded governed AI runtime assist",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.applyDeliveryPlan({
        plan: {
          items: [
            {
              iteration: "PI-2026-03 / Iteration 1",
              plannedBusinessValue: 10,
              piObjectiveType: "Committed",
              subject: "Deliver the first bounded governed runtime-assist slice for PI-2026-03",
              target_pi: "PI-2026-03",
              type: "PI Objective",
            },
            {
              executionClassification: "Enabler",
              iteration: "PI-2026-03 / Iteration 1",
              subject: "Enabler: Define the invocation and caller-control path",
              target_pi: "PI-2026-03",
              type: "Feature",
            },
          ],
          schema_version: 1,
        },
        recordId: 251,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "plan_feature_missing_leaf_front" &&
      /User story or Defect child/.test(error.message),
  );
});

test("applyDeliveryPlan rejects an active PI Objective missing execution contract before mutation", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/420") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "planning" },
                type: { title: "Epic" },
              },
              id: 420,
              lockVersion: 9,
              subject: "Build Workspace Governance Control Fabric foundation",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.applyDeliveryPlan({
        plan: {
          items: [
            {
              actualBusinessValue: 0,
              deliveryTeam: "Platform Architecture",
              description: [
                "## Outcome",
                "",
                "Deliver the runtime skeleton foundation.",
                "",
                "## Why This PI",
                "",
                "The control fabric needs a real runtime seam.",
                "",
                "## Success Signal",
                "",
                "The first runtime feature can run locally.",
                "",
                "## Execution Context",
                "",
                "- Owner Repo: workspace-governance-control-fabric",
                "- Parent Item: #420 Build Workspace Governance Control Fabric foundation",
                "- Delivery Team: Platform Architecture",
                "- Iteration: PI-2026-03 / Iteration 1",
              ].join("\n"),
              iteration: "PI-2026-03 / Iteration 1",
              ownerRepo: "workspace-governance-control-fabric",
              plannedBusinessValue: 8,
              status: "in-progress",
              subject: "Deliver the control-fabric runtime skeleton foundation for PI-2026-03",
              target_pi: "PI-2026-03",
              type: "PI Objective",
            },
          ],
          schema_version: 1,
        },
        recordId: 420,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "plan_item_execution_contract_invalid" &&
      /PI Objective Type/.test(error.message) &&
      /Assignee/.test(error.message),
  );

  assert.equal(
    calls.some(({ options }) => options.method === "POST" || options.method === "PATCH"),
    false,
  );
});

test("applyDeliveryPlan forwards full epic_updates governance fields before child planning", async () => {
  const calls = [];
  const option = (id, title) => ({ href: `/api/v3/custom_options/${id}`, title });
  const principal = (id, title) => ({ href: `/api/v3/users/${id}`, title });
  let rootPayload = {
    _links: {
      status: { title: "new" },
      type: { title: "Epic" },
    },
    customField13: "Initiating",
    customField14: "PI-2026-03",
    id: 629,
    lockVersion: 9,
    subject: "Activate CGG as an operational dev-integration service",
  };
  const anchorPayload = {
    _links: {
      status: { title: "done" },
      type: { title: "Epic" },
    },
    customField40: "governed-ai-control-plane",
    id: 395,
    lockVersion: 3,
    subject: "Build Context Governance Gateway Phase 1 local foundation",
  };
  const upstreamPayload = {
    _links: {
      status: { title: "done" },
      type: { title: "Epic" },
    },
    customField40: "governed-ai-control-plane",
    id: 583,
    lockVersion: 4,
    subject: "Park full Context Governance Gateway maturity path",
  };
  const piObjectivePayload = {
    _links: {
      parent: { href: "/api/v3/work_packages/629" },
      status: { title: "new" },
      type: { title: "PI Objective" },
    },
    customField14: "PI-2026-03",
    id: 631,
    lockVersion: 1,
    subject: "Activate CGG as an operational dev-integration service for PI-2026-03",
  };
  const projectElements = () => [
    rootPayload,
    anchorPayload,
    upstreamPayload,
    piObjectivePayload,
  ];

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/629") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(rootPayload),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/395") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(anchorPayload),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: projectElements(),
              },
              count: projectElements().length,
              offset: 1,
              pageSize: 100,
              total: projectElements().length,
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [],
              },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  type: {
                    _links: {
                      allowedValues: [
                        "Feature",
                        "Milestone",
                        "PI Objective",
                        "Risk",
                        "User story",
                        "Defect",
                        "Task",
                      ].map((title, index) => ({
                        href: `/api/v3/types/${index + 11}`,
                        title,
                      })),
                    },
                  },
                  customField13: {
                    location: "payload",
                    name: "PM² Phase",
                    type: "String",
                    writable: true,
                  },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField40: {
                    location: "payload",
                    name: "Initiative Family",
                    type: "String",
                    writable: true,
                  },
                  customField41: {
                    location: "payload",
                    name: "Lineage Role",
                    type: "String",
                    writable: true,
                  },
                  customField42: {
                    location: "payload",
                    name: "Architecture Anchor Ref",
                    type: "String",
                    writable: true,
                  },
                  customField43: {
                    location: "payload",
                    name: "Required Upstream Ref",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        ["/api/v3/work_packages/395/form", "/api/v3/work_packages/629/form"].includes(
          parsedUrl.pathname,
        )
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [principal(101, "Workspace Governance")],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [principal(101, "Workspace Governance")],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                  customField13: {
                    location: "payload",
                    name: "PM² Phase",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [option(1302, "Executing")],
                    },
                  },
                  customField20: {
                    location: "payload",
                    name: "Sponsor",
                    type: "String",
                    writable: true,
                  },
                  customField21: {
                    location: "payload",
                    name: "Business Objective",
                    type: "Formattable",
                    writable: true,
                  },
                  customField22: {
                    location: "payload",
                    name: "Success Criteria",
                    type: "Formattable",
                    writable: true,
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField40: {
                    location: "payload",
                    name: "Initiative Family",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [option(4001, "governed-ai-control-plane")],
                    },
                  },
                  customField41: {
                    location: "payload",
                    name: "Lineage Role",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [option(4104, "bounded-activation")],
                    },
                  },
                  customField42: {
                    location: "payload",
                    name: "Architecture Anchor Ref",
                    type: "String",
                    writable: true,
                  },
                  customField43: {
                    location: "payload",
                    name: "Required Upstream Ref",
                    type: "String",
                    writable: true,
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/631/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/629") {
        const body = JSON.parse(options.body ?? "{}");
        assert.deepEqual(body._links.status, {
          href: "/api/v3/statuses/2",
          title: "in-progress",
        });
        assert.deepEqual(body._links.assignee, principal(101, "Workspace Governance"));
        assert.deepEqual(body._links.responsible, principal(101, "Workspace Governance"));
        assert.deepEqual(body.customField13, option(1302, "Executing"));
        assert.equal(body.customField20, "mfshaf7");
        assert.equal(body.customField21.raw, "Activate CGG as devint.");
        assert.equal(body.customField22.raw, "- Active devint profile.");
        assert.equal(body.customField30, "context-governance-gateway");
        assert.deepEqual(body.customField40, option(4001, "governed-ai-control-plane"));
        assert.deepEqual(body.customField41, option(4104, "bounded-activation"));
        assert.equal(body.customField42, "openproject://work_packages/395");
        assert.equal(body.customField43, "openproject://work_packages/583");

        rootPayload = {
          ...rootPayload,
          _links: {
            ...rootPayload._links,
            assignee: body._links.assignee,
            responsible: body._links.responsible,
            status: body._links.status,
          },
          customField13: body.customField13.title,
          customField20: body.customField20,
          customField21: body.customField21,
          customField22: body.customField22,
          customField30: body.customField30,
          customField40: body.customField40.title,
          customField41: body.customField41.title,
          customField42: body.customField42,
          customField43: body.customField43,
          lockVersion: rootPayload.lockVersion + 1,
        };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(rootPayload),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.applyDeliveryPlan({
    plan: {
      epic_updates: {
        architecture_anchor_ref: "openproject://work_packages/395",
        assignee_login: "Workspace Governance",
        business_objective: "Activate CGG as devint.",
        initiative_family: "governed-ai-control-plane",
        lineage_role: "bounded-activation",
        owner_repo: "context-governance-gateway",
        pm2_phase: "Executing",
        responsible_login: "Workspace Governance",
        required_upstream_ref: "openproject://work_packages/583",
        sponsor: "mfshaf7",
        status: "in-progress",
        success_criteria: "- Active devint profile.",
        target_pi: "PI-2026-03",
      },
      items: [
        {
          subject: "Activate CGG as an operational dev-integration service for PI-2026-03",
          type: "PI Objective",
        },
      ],
      schema_version: 1,
    },
    recordId: 629,
  });

  assert.equal(result.planResult.epic.updated, true);
  assert.equal(result.planResult.summary.reused_count, 1);
  assert.equal(result.planResult.summary.created_count, 0);
  assert.equal(result.planResult.epic.changes.ownerRepo.to, "context-governance-gateway");
  assert.equal(result.planResult.epic.changes.initiativeFamily.to, "governed-ai-control-plane");
  assert.equal(result.planResult.epic.changes.lineageRole.to, "bounded-activation");
  assert.equal(result.planResult.epic.changes.architectureAnchorRef.to, "openproject://work_packages/395");
  assert.equal(result.planResult.epic.changes.requiredUpstreamRef.to, "openproject://work_packages/583");
  assert.equal(result.planResult.epic.changes.assignee_login.to, "Workspace Governance");
  assert.equal(result.planResult.epic.changes.responsible_login.to, "Workspace Governance");
});

test("applyDeliveryPlan reports initiative lineage validation as validation_failure", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/629") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Epic" },
              },
              customField13: "Initiating",
              customField14: "PI-2026-03",
              id: 629,
              lockVersion: 9,
              subject: "Activate CGG as an operational dev-integration service",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "new" },
                      type: { title: "Epic" },
                    },
                    customField13: "Initiating",
                    customField14: "PI-2026-03",
                    id: 629,
                    subject: "Activate CGG as an operational dev-integration service",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/629/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                  customField13: {
                    location: "payload",
                    name: "PM² Phase",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/1302", title: "Executing" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  await assert.rejects(
    () =>
      client.applyDeliveryPlan({
        plan: {
          epic_updates: {
            pm2_phase: "Executing",
            status: "in-progress",
            target_pi: "PI-2026-03",
          },
          items: [],
          schema_version: 1,
        },
        recordId: 629,
      }),
    (error) =>
      error.errorClass === "validation_failure" &&
      error.details === "initiative-lineage-state-invalid" &&
      /Initiative Family is required/.test(error.message),
  );

  assert.equal(
    calls.some(({ options }) => options.method === "PATCH"),
    false,
  );
});

test("applyDeliveryPlan suppresses optional create fields absent from non-execution type forms", async () => {
  const calls = [];
  const principal = (id, title) => ({ href: `/api/v3/users/${id}`, title });
  const rootPayload = {
    _links: {
      priority: { href: "/api/v3/priorities/8", title: "Normal" },
      status: { title: "in-progress" },
      type: { title: "Epic" },
    },
    id: 629,
    lockVersion: 4,
    subject: "Activate CGG as an operational dev-integration service",
  };
  let milestonePayload = {
    _links: {
      priority: { href: "/api/v3/priorities/8", title: "Normal" },
      status: { title: "new" },
      type: { title: "Milestone" },
    },
    customField30: "workspace-governance",
    customField31: "Workspace Governance",
    customField32: "PI-2026-03 / Iteration 1",
    description: {
      format: "markdown",
      raw: "## Exit Condition\n\nCGG is launchable.",
    },
    id: 645,
    lockVersion: 1,
    subject: "CGG active devint service is launchable and smoke-proven",
  };

  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/629") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(rootPayload),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/645") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(milestonePayload),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [rootPayload],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/relations") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [],
              },
              count: 0,
              offset: 1,
              pageSize: 100,
              total: 0,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const requestPayload = JSON.parse(options.body ?? "{}");
        if (!requestPayload?._links?.type?.href) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [
                          { href: "/api/v3/types/2", title: "Milestone" },
                        ],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { title: "new" },
                  },
                },
                schema: {
                  assignee: {
                    _links: {
                      allowedValues: [principal(7, "Workspace Governance")],
                    },
                  },
                  responsible: {
                    _links: {
                      allowedValues: [principal(7, "Workspace Governance")],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  customField32: {
                    location: "payload",
                    name: "Iteration",
                    type: "String",
                    writable: true,
                  },
                  version: {
                    writable: false,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/versions/5", title: "PI-2026-03" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const body = JSON.parse(options.body ?? "{}");
        assert.equal(body.customField33, undefined);
        assert.equal(body.customField34, undefined);
        assert.equal(body.customField35, undefined);
        assert.equal(body.customField30, "workspace-governance");
        assert.equal(body.customField31, "Workspace Governance");
        assert.equal(body.customField32, "PI-2026-03 / Iteration 1");
        assert.equal(body.customField14, undefined);
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify(milestonePayload),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/645") {
        const body = JSON.parse(options.body ?? "{}");
        assert.deepEqual(body._links.parent, {
          href: "/api/v3/work_packages/629",
        });
        milestonePayload = {
          ...milestonePayload,
          _links: {
            ...milestonePayload._links,
            parent: body._links.parent,
          },
          lockVersion: milestonePayload.lockVersion + 1,
        };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(milestonePayload),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.applyDeliveryPlan({
    plan: {
      items: [
        {
          acceptanceCriteria: "- CGG profile is active.",
          assigneeLogin: "Workspace Governance",
          definitionOfDone: "- Milestone closes with evidence.",
          definitionOfReady: "- Activation features are ready.",
          deliveryTeam: "Workspace Governance",
          description: "## Exit Condition\n\nCGG is launchable.",
          iteration: "PI-2026-03 / Iteration 1",
          ownerRepo: "workspace-governance",
          responsibleLogin: "Workspace Governance",
          status: "new",
          subject: "CGG active devint service is launchable and smoke-proven",
          type: "Milestone",
        },
      ],
      schema_version: 1,
    },
    recordId: 629,
  });

  const [created] = result.planResult.created;
  assert.equal(created.type, "Milestone");
  assert.deepEqual(created.creation_applied.suppressed_custom_fields, [
    {
      field_name: "Acceptance Criteria",
      input_name: "acceptanceCriteria",
      reason: "field_not_exposed_for_type",
      status: "new",
      type: "Milestone",
    },
    {
      field_name: "Definition of Ready",
      input_name: "definitionOfReady",
      reason: "field_not_exposed_for_type",
      status: "new",
      type: "Milestone",
    },
    {
      field_name: "Definition of Done",
      input_name: "definitionOfDone",
      reason: "field_not_exposed_for_type",
      status: "new",
      type: "Milestone",
    },
  ]);
});

test("applyDeliveryPlan reuses existing nodes and updates a matching child", async () => {
  const calls = [];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: "Initiating",
              customField14: "PI-2026-01",
              id: 38,
              lockVersion: 9,
              subject: "Productize governed local-agent platform",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Productize governed local-agent platform",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "in-progress" },
                      type: { title: "Feature" },
                    },
                    id: 61,
                    lockVersion: 5,
                    customField36: "Enabler",
                    subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    id: 72,
                    lockVersion: 2,
                    subject: "Disposable ART scope placeholder",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "ready" },
                      type: { title: "User story" },
                    },
                    id: 67,
                    lockVersion: 4,
                    customField36: "Enabler",
                    subject: "Enabler: Brokerize delivery initiative governance update",
                  },
                  {
                    _links: {
                      parent: { href: "/api/v3/work_packages/61" },
                      status: { title: "new" },
                      type: { title: "User story" },
                    },
                    id: 70,
                    lockVersion: 3,
                    customField36: "Enabler",
                    subject: "Enabler: Brokerize delivery plan apply and reconciliation",
                  },
                ],
              },
              count: 5,
              offset: 1,
              pageSize: 100,
              total: 5,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/61/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                        { href: "/api/v3/custom_options/3603", title: "Improvement" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/67/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                        { href: "/api/v3/custom_options/3603", title: "Improvement" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/70/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  status: {
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/statuses/1", title: "new" },
                        { href: "/api/v3/statuses/2", title: "in-progress" },
                      ],
                    },
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                        { href: "/api/v3/custom_options/3603", title: "Improvement" },
                      ],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/67") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/61" },
                status: { title: "in-progress" },
                type: { title: "User story" },
              },
              id: 67,
              lockVersion: 4,
              subject: "Enabler: Brokerize delivery initiative governance update",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/72") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                parent: { href: "/api/v3/work_packages/38" },
                status: { title: "new" },
                type: { title: "Feature" },
              },
              id: 72,
              lockVersion: 2,
              subject: "Disposable ART scope placeholder",
            }),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.applyDeliveryPlan({
    plan: {
      items: [
        {
          children: [
            {
              executionClassification: "Enabler",
              status: "in-progress",
              subject: "Enabler: Brokerize delivery initiative governance update",
              type: "User story",
            },
            {
              executionClassification: "Enabler",
              status: "new",
              subject: "Enabler: Brokerize delivery plan apply and reconciliation",
              type: "User story",
            },
          ],
          executionClassification: "Enabler",
          subject: "Enabler: Brokerize core delivery control commands behind internal APIs",
          type: "Feature",
        },
      ],
      schema_version: 1,
    },
    recordId: 38,
  });

  const patchCall = calls.find(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/67",
  );
  assert.ok(patchCall);
  assert.ok(
    calls.every(
      (call) =>
        !(
          call.options.method === "POST" &&
          new URL(call.url).pathname === "/api/v3/work_packages/72/form"
        ),
    ),
  );
  assert.equal(result.planResult.summary.updated_count, 1);
  assert.equal(result.planResult.summary.reused_count, 2);
  assert.equal(result.planResult.summary.created_count, 0);
  assert.equal(result.planResult.summary.retired_count, 0);
});

test("applyDeliveryPlan defers execution classification when a create form omits it", async () => {
  const calls = [];
  let featureFetchCount = 0;
  let featurePatchCount = 0;
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField13: "Planning",
              customField14: "PI-2026-03",
              id: 38,
              lockVersion: 9,
              subject: "Extract the governance engine",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    id: 38,
                    subject: "Extract the governance engine",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        const requestPayload = JSON.parse(options.body ?? "{}");
        const requestedTypeHref = requestPayload?._links?.type?.href ?? null;

        if (!requestedTypeHref) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                _embedded: {
                  schema: {
                    type: {
                      _links: {
                        allowedValues: [{ href: "/api/v3/types/4", title: "Feature" }],
                      },
                    },
                  },
                },
              }),
          };
        }

        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { title: "new" },
                  },
                },
                schema: {
                  customField30: {
                    location: "payload",
                    name: "Owner Repo",
                    type: "String",
                    writable: true,
                  },
                  customField31: {
                    location: "payload",
                    name: "Delivery Team",
                    type: "String",
                    writable: true,
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "new" },
                type: { title: "Feature" },
              },
              id: 80,
              lockVersion: 1,
              subject: "Enabler: Package the standalone governance engine",
            }),
        };
      }

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/80") {
        featureFetchCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(
              featureFetchCount >= 3
                ? {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    customField30: "workspace-governance",
                    customField31: "Platform Architecture",
                    customField36: "Enabler",
                    id: 80,
                    lockVersion: 4,
                    subject: "Enabler: Package the standalone governance engine",
                  }
                : {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    customField30: "workspace-governance",
                    customField31: "Platform Architecture",
                    id: 80,
                    lockVersion: featureFetchCount === 1 ? 2 : 3,
                    subject: "Enabler: Package the standalone governance engine",
                  },
            ),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/work_packages/80/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [{ href: "/api/v3/custom_options/3602", title: "Enabler" }],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (options.method === "PATCH" && parsedUrl.pathname === "/api/v3/work_packages/80") {
        featurePatchCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(
              featurePatchCount === 1
                ? {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    customField30: "workspace-governance",
                    customField31: "Platform Architecture",
                    id: 80,
                    lockVersion: 3,
                    subject: "Enabler: Package the standalone governance engine",
                  }
                : {
                    _links: {
                      parent: { href: "/api/v3/work_packages/38" },
                      status: { title: "new" },
                      type: { title: "Feature" },
                    },
                    customField30: "workspace-governance",
                    customField31: "Platform Architecture",
                    customField36: "Enabler",
                    id: 80,
                    lockVersion: 4,
                    subject: "Enabler: Package the standalone governance engine",
                  },
            ),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.applyDeliveryPlan({
    plan: {
      items: [
        {
          deliveryTeam: "Platform Architecture",
          executionClassification: "Enabler",
          ownerRepo: "workspace-governance",
          subject: "Package the standalone governance engine",
          type: "Feature",
        },
      ],
      schema_version: 1,
    },
    recordId: 38,
  });

  assert.equal(result.planResult.summary.created_count, 1);
  const patchCalls = calls.filter(
    (call) =>
      call.options.method === "PATCH" &&
      new URL(call.url).pathname === "/api/v3/work_packages/80",
  );
  assert.equal(patchCalls.length, 2);
  const deferredPatchPayload = JSON.parse(patchCalls[1].options.body);
  assert.deepEqual(deferredPatchPayload.customField36, {
    href: "/api/v3/custom_options/3602",
    title: "Enabler",
  });
});

test("Refinement uses native coordinated plan writer for existing Feature PI commitment and Iteration", async () => {
  const calls = [];
  const payloads = new Map([
    [
      38,
      {
        _links: {
          status: { title: "in-progress" },
          type: { title: "Epic" },
        },
        customField14: "PI-2026-02",
        id: 38,
        lockVersion: 9,
        subject: "Introduce governed work tracking controls",
      },
    ],
    [
      60,
      {
        _links: {
          parent: { href: "/api/v3/work_packages/38" },
          status: { title: "new" },
          type: { title: "PI Objective" },
          version: { href: "/api/v3/versions/5", title: "PI-2026-02" },
        },
        customField14: "PI-2026-02",
        id: 60,
        lockVersion: 2,
        subject: "Deliver proportional work-home controls",
      },
    ],
    [
      61,
      {
        _links: {
          parent: { href: "/api/v3/work_packages/38" },
          status: { title: "new" },
          type: { title: "Feature" },
        },
        customField36: "Enabler",
        id: 61,
        lockVersion: 5,
        subject: "Enabler: Enforce broker plan apply metadata",
      },
    ],
    [
      67,
      {
        _links: {
          parent: { href: "/api/v3/work_packages/61" },
          status: { title: "new" },
          type: { title: "User story" },
        },
        customField36: "Enabler",
        id: 67,
        lockVersion: 4,
        subject: "Enabler: Persist Target PI during first plan apply",
      },
    ],
  ]);
  payloads.set(68, {
    id: 68, lockVersion: 4, subject: "Enabler: Retired scope", description: {raw: "Preserved historical retirement"},
    _links: {parent: {href: "/api/v3/work_packages/38"}, status: {title: "retired"}, type: {title: "Feature"}},
    customField36: "Enabler",
  });
  const retiredBefore = structuredClone(payloads.get(68));
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payloads.get(38)),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [...payloads.values()],
              },
              count: payloads.size,
              offset: 1,
              pageSize: 100,
              total: payloads.size,
            }),
        };
      }

      const formMatch = parsedUrl.pathname.match(/^\/api\/v3\/work_packages\/(\d+)\/form$/);
      if (options.method === "POST" && formMatch) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                schema: {
                  customField32: { location: "payload", name: "Iteration", type: "String", writable: true },
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                  version: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/versions/5", title: "PI-2026-02" }],
                    },
                  },
                },
              },
            }),
        };
      }

      const workPackageMatch = parsedUrl.pathname.match(/^\/api\/v3\/work_packages\/(\d+)$/);
      if (options.method === "PATCH" && workPackageMatch) {
        const id = Number.parseInt(workPackageMatch[1], 10);
        const current = payloads.get(id);
        const body = JSON.parse(options.body ?? "{}");
        assert.ok(current);
        if (Object.hasOwn(body,"customField14")) {
          assert.equal(body.customField14, "PI-2026-02");
          assert.deepEqual(body._links.version, {href:"/api/v3/versions/5",title:"PI-2026-02"});
        }
        const patched = {
          ...current,
          _links: {
            ...current._links,
            ...(body._links ?? {}),
          },
          ...(Object.hasOwn(body,"customField14") ? {customField14:body.customField14} : {}),
          ...(body.customField32 ? {customField32:body.customField32} : {}),
          lockVersion: current.lockVersion + 1,
        };
        payloads.set(id, patched);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(patched),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const nativeTree = () => {
    const from = (id) => {
      const payload = payloads.get(id);
      return {id,type:payload._links.type.title,subject:payload.subject,status:payload._links.status.title,
        target_pi:payload.customField14,iteration:payload.customField32,execution_classification:payload.customField36,
        children:[...payloads.values()].filter(child=>child._links.parent?.href===`/api/v3/work_packages/${id}`).map(child=>from(child.id))};
    };
    return from(38);
  };
  const reviewed = (node) => ({id:String(node.id),kind:node.type,title:node.subject,children:node.children.map(reviewed)});
  const fields = ["target_pi","iteration"].map(backend_field=>({backend_field,required:true,target_node_ids:["60","61","67"],route_binding:{operation_kind:"plan_apply",oos_route:"POST /v1/delivery-initiatives/{delivery_id}/plan/apply"}}));
  const sourceAdapter = {async readDeliverySnapshot(){return {deliveryRef:"openproject://work_packages/38",tree:nativeTree()};},async readCanonicalState({snapshot}){return snapshot;}};
  const deliveryService = createDeliveryService({openProjectClient:client,audit:{emit(){}}});
  const nativeApply = deliveryService.applyDeliveryPlan.bind(deliveryService);
  let nativeResult;
  deliveryService.applyDeliveryPlan = async (input) => {nativeResult = await nativeApply(input);return nativeResult;};
  const activities = createRefinementActivities({deliveryService,sourceAdapter});
  const input = {callerId:"console",operation:{operation_id:"planning",kind:"plan_apply",status:"planned",oos_route:fields[0].route_binding.oos_route},
    packet:{target_tree:reviewed(nativeTree()),draft_groups:[{fields}]},
    request:{delivery_id:"delivery-38",correlation_id:"native-planning",accepted_draft:{metadata_values:{target_pi:"PI-2026-02",iteration:"PI-2026-02 / Iteration 1"}}}};
  const operation = await activities.applyRefinementOperation(input);
  assert.deepEqual(operation.created_refs,[]);
  assert.equal(operation.updated_refs.length,3);
  await activities.readRefinementCanonicalState({...input,operationResults:[operation]});
  const beforeReplay = calls.length;
  const replay = await activities.applyRefinementOperation(input);
  assert.equal(calls.length,beforeReplay,"replay reads the canonical snapshot without a second native mutation");
  assert.equal(replay.reused_refs.length,3);
  for (const id of [60,61,67]) {
    assert.equal(payloads.get(id).customField32,"PI-2026-02 / Iteration 1");
    assert.equal(payloads.get(id)._links.status.title,"new");
  }
  const nativePatches = calls.filter(call=>call.options.method==="PATCH");
  assert.equal(nativePatches.length,3);
  assert.deepEqual(payloads.get(68), retiredBefore, "native planning must preserve retired work without assigning current PI or metadata");
  assert.ok(!nativePatches.some(call => new URL(call.url).pathname.endsWith("/68")));

  assert.ok(nativePatches.every(call=>!JSON.parse(call.options.body)._links?.status));
  assert.equal(nativeResult.plan_result.summary.created_count, 0);
  assert.equal(nativeResult.plan_result.summary.updated_count, 3);
  assert.deepEqual(
    nativeResult.plan_result.updated.map((item) => item.target_pi),
    ["PI-2026-02", "PI-2026-02", "PI-2026-02"],
  );
  assert.deepEqual(
    nativeResult.plan_result.updated.filter(item=>item.id!==60).map((item) => item.changes_applied?.roadmap_version_projection?.status),
    ["write_payload_applied", "write_payload_applied"],
  );
});

test("applyDeliveryPlan creates committed children with Target PI and roadmap version projection", async () => {
  const calls = [];
  const createdRecords = new Map();
  let nextCreatedId = 80;
  const typeOptions = [
    { href: "/api/v3/types/11", title: "PI Objective" },
    { href: "/api/v3/types/12", title: "Feature" },
    { href: "/api/v3/types/13", title: "User story" },
  ];
  const client = createOpenProjectClient({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsedUrl = new URL(url);

      if (options.method === "GET" && parsedUrl.pathname === "/api/v3/work_packages/38") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _links: {
                status: { title: "in-progress" },
                type: { title: "Epic" },
              },
              customField14: "PI-2026-02",
              id: 38,
              lockVersion: 9,
              subject: "Introduce governed work tracking controls",
            }),
        };
      }

      if (
        options.method === "GET" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                elements: [
                  {
                    _links: {
                      status: { title: "in-progress" },
                      type: { title: "Epic" },
                    },
                    customField14: "PI-2026-02",
                    id: 38,
                    subject: "Introduce governed work tracking controls",
                  },
                ],
              },
              count: 1,
              offset: 1,
              pageSize: 100,
              total: 1,
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages/form"
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              _embedded: {
                payload: {
                  _links: {
                    status: { href: "/api/v3/statuses/1", title: "new" },
                  },
                },
                schema: {
                  customField14: {
                    location: "payload",
                    name: "Target PI",
                    type: "String",
                    writable: true,
                  },
                  customField36: {
                    location: "payload",
                    name: "Execution Classification",
                    type: "String",
                    writable: true,
                    _links: {
                      allowedValues: [
                        { href: "/api/v3/custom_options/3601", title: "Business" },
                        { href: "/api/v3/custom_options/3602", title: "Enabler" },
                      ],
                    },
                  },
                  status: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/statuses/1", title: "new" }],
                    },
                  },
                  type: {
                    _links: {
                      allowedValues: typeOptions,
                    },
                  },
                  version: {
                    _links: {
                      allowedValues: [{ href: "/api/v3/versions/5", title: "PI-2026-02" }],
                    },
                  },
                },
              },
            }),
        };
      }

      if (
        options.method === "POST" &&
        parsedUrl.pathname === "/api/v3/projects/workspace-delivery-art/work_packages"
      ) {
        const body = JSON.parse(options.body ?? "{}");
        assert.equal(body.customField14, "PI-2026-02");
        assert.deepEqual(body._links.version, {
          href: "/api/v3/versions/5",
          title: "PI-2026-02",
        });
        const createdId = nextCreatedId++;
        const record = {
          _links: {
            status: body._links.status ?? { href: "/api/v3/statuses/1", title: "new" },
            type: body._links.type,
            version: body._links.version,
          },
          customField14: body.customField14,
          customField36: body.customField36?.title ?? body.customField36 ?? null,
          id: createdId,
          lockVersion: 1,
          subject: body.subject,
        };
        createdRecords.set(createdId, record);
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify(record),
        };
      }

      const workPackageMatch = parsedUrl.pathname.match(/^\/api\/v3\/work_packages\/(\d+)$/);
      if (options.method === "GET" && workPackageMatch) {
        const id = Number.parseInt(workPackageMatch[1], 10);
        const record = createdRecords.get(id);
        if (record) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(record),
          };
        }
      }

      if (options.method === "PATCH" && workPackageMatch) {
        const id = Number.parseInt(workPackageMatch[1], 10);
        const record = createdRecords.get(id);
        const body = JSON.parse(options.body ?? "{}");
        assert.ok(record);
        assert.ok(body._links?.parent?.href);
        const patched = {
          ...record,
          _links: {
            ...record._links,
            parent: body._links.parent,
          },
          lockVersion: record.lockVersion + 1,
        };
        createdRecords.set(id, patched);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(patched),
        };
      }

      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });

  const result = await client.applyDeliveryPlan({
    plan: {
      items: [
        {
          subject: "Deliver proportional work-home controls",
          target_pi: "PI-2026-02",
          type: "PI Objective",
        },
        {
          children: [
            {
              executionClassification: "Enabler",
              subject: "Persist Target PI during first plan apply",
              target_pi: "PI-2026-02",
              type: "User story",
            },
          ],
          executionClassification: "Enabler",
          subject: "Enforce broker plan apply metadata",
          target_pi: "PI-2026-02",
          type: "Feature",
        },
      ],
      schema_version: 1,
    },
    recordId: 38,
  });

  assert.equal(result.planResult.summary.created_count, 3);
  assert.deepEqual(
    result.planResult.created.map((item) => item.target_pi),
    ["PI-2026-02", "PI-2026-02", "PI-2026-02"],
  );
  assert.deepEqual(
    result.planResult.created.map((item) => item.creation_applied?.roadmap_version_projection?.status),
    ["write_payload_applied", "write_payload_applied", "write_payload_applied"],
  );
  const createCalls = calls.filter(
    (call) =>
      call.options.method === "POST" &&
      new URL(call.url).pathname === "/api/v3/projects/workspace-delivery-art/work_packages",
  );
  assert.equal(createCalls.length, 3);
});

test("native integer updates reject partial parsing before any work-package mutation", async () => {
  for (const value of ["1.5", "0x10", "1e3", "12abc", "9007199254740993"]) {
    const calls=[];
    const client=createOpenProjectClient({config,fetchImpl:async(url,options)=>{
      const path=new URL(url).pathname; calls.push({path,method:options.method});
      const payload=path.endsWith('/form') ? {_embedded:{schema:{customField90:{name:'Planned Business Value',type:'Integer',writable:true}}}}
        : {id:56,lockVersion:1,subject:'Implement source validation',_links:{type:{title:'Task'},status:{title:'new'}}};
      return {ok:true,status:200,text:async()=>JSON.stringify(payload)};
    }});
    await assert.rejects(client.updateDeliveryWorkItem({recordId:56,plannedBusinessValue:value}),error=>error.details==='invalid_custom_field_integer');
    assert.equal(calls.some(call=>call.method==='PATCH'),false);
  }
});

test("PI preparation patches an open objective from its current writable form revision", async () => {
  const updatedAt = "2026-12-01T00:00:00.000Z";
  const record = {
    id: 56,
    lockVersion: 4,
    updatedAt,
    customField14: "PI-2026-04",
    customField32: "PI-2026-04 / Iteration 1",
    subject: "Keep approved source visible",
    description: { raw: "## Existing note\n\nKeep this note." },
    _links: { type: { title: "PI Objective" }, status: { title: "new" } },
  };
  const piPreparation = {
    expected_updated_at: updatedAt,
    outcome: "Show the exact reviewed source.",
    why_this_pi: "Keep resumption safe.",
    success_signal: "The same approved commit reopens.",
  };
  const scenarios = [
    { current: record, canWrite: true },
    { current: { ...record, updatedAt: "2026-12-01T00:00:01.000Z" }, canWrite: false },
    { current: { ...record, _links: { ...record._links, status: { title: "done" } } }, canWrite: false },
  ];

  for (const { current, canWrite } of scenarios) {
    const patches = [];
    const client = createOpenProjectClient({
      config,
      fetchImpl: async (url, options) => {
        const path = new URL(url).pathname;
        let payload = current;
        if (path.endsWith("/form")) {
          payload = { _embedded: { schema: {
            description: { type: "Formattable", writable: true },
            customField14: { location: "payload", name: "Target PI", type: "String", writable: true },
            customField32: { location: "payload", name: "Iteration", type: "String", writable: true },
          } } };
        } else if (options.method === "PATCH") {
          const patch = JSON.parse(options.body);
          patches.push(patch);
          payload = { ...current, ...patch, lockVersion: 5 };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      },
    });
    const prepare = () => client.updateDeliveryWorkItem({ recordId: 56, piPreparation });

    if (!canWrite) {
      await assert.rejects(prepare, (error) => error.details === "delivery_pi_preparation_stale");
      assert.deepEqual(patches, []);
      continue;
    }
    await prepare();
    assert.equal(patches.length, 1);
    assert.equal(patches[0].lockVersion, 4);
    const raw = patches[0].description.raw;
    assert.match(raw, /## Existing note\n\nKeep this note\./);
    assert.match(raw, /## Outcome\n\nShow the exact reviewed source\./);
    assert.match(raw, /## Why This PI\n\nKeep resumption safe\./);
    assert.match(raw, /## Success Signal\n\nThe same approved commit reopens\./);
  }
});

test("native Refinement leaves PI objective business value out of writable preparation", async () => {
 for(const [type,value] of [["Integer",8],["Float",1.5]]) {
  const root={id:56,lockVersion:1,subject:"Architecture work",customField90:value,_links:{type:{title:"Epic"},status:{title:"new"}}};
  const client=createOpenProjectClient({config,fetchImpl:async(url,options)=>{
   const path=new URL(url).pathname;
   const payload=path.endsWith('/form') ? {_embedded:{schema:{customField90:{name:'Planned Business Value',type,writable:true}}}}
    : path.includes('/projects/') ? {_embedded:{elements:[root]},total:1,count:1,offset:1,pageSize:100} : root;
   return {ok:true,status:200,text:async()=>JSON.stringify(payload)};
  }});
  const source=await client.getRefinementDeliveryTree({recordId:56});
  assert.equal(source.fieldMetadata['56'].planned_business_value, undefined);
 }
});


test("native User form resolves hidden logins by Catalog identity and retains target assignment restrictions", async () => {
  for (const allowed of [true, false]) {
    const calls=[];
    const principalReader=async()=>[{login:"runtime-team",href:"/api/v3/users/6"}];
    const current={id:56,lockVersion:1,subject:"Runtime risk",_links:{type:{title:"Risk"},status:{title:"new"}}};
    const client=createOpenProjectClient({config,principalReader,fetchImpl:async(url,options)=>{
      const path=new URL(url).pathname;calls.push({path,method:options.method,body:options.body});
      let payload;
      if(path.endsWith('/form'))payload={_embedded:{schema:{assignee:{type:"User",writable:true,_links:{allowedValues:{href:"/api/v3/work_packages/56/available_assignees"}}},responsible:{type:"User",writable:true,_links:{allowedValues:{href:"/api/v3/work_packages/56/available_assignees"}}}}}};
      else if(path.endsWith('/available_assignees'))payload={total:1,_embedded:{elements:[{_type:"User",name:"Runtime Team",_links:{self:{href:allowed?"/api/v3/users/6":"/api/v3/users/99",title:"Runtime Team"}}},{_type:"User",name:"runtime-team",_links:{self:{href:"/api/v3/users/100",title:"runtime-team"}}}]}};
      else if(options.method==='PATCH')payload={...current,...JSON.parse(options.body),lockVersion:2};
      else payload=current;
      return {ok:true,status:200,text:async()=>JSON.stringify(payload)};
    }});
    const action=()=>client.updateDeliveryWorkItem({recordId:56,assigneeLogin:"runtime-team",responsibleLogin:"runtime-team"});
    if(allowed){await action();const patch=calls.find(call=>call.method==='PATCH');assert.ok(patch);assert.equal(JSON.parse(patch.body)._links.assignee.href,"/api/v3/users/6");assert.equal(JSON.parse(patch.body)._links.responsible.href,"/api/v3/users/6");}
    else {await assert.rejects(action,error=>error.details==='missing_allowed_value_link');assert.equal(calls.some(call=>call.method==='PATCH'),false);}
  }
});

test("native Refinement User projection preserves scoped login keys for hidden-login readback",async()=>{
 const root={id:55,lockVersion:1,subject:"Runtime foundation",_links:{type:{title:"Epic"},status:{title:"new"}}};
 const child={id:56,lockVersion:1,subject:"Runtime risk",_links:{type:{title:"Risk"},status:{title:"new"},parent:{href:"/api/v3/work_packages/55"},assignee:{href:"/api/v3/users/6",title:"Runtime Team"},responsible:{href:"/api/v3/users/6",title:"Runtime Team"}}};
 const client=createOpenProjectClient({config,principalReader:async()=>[{login:"runtime-team",href:"/api/v3/users/6"},{login:"outside-this-item",href:"/api/v3/users/99"}],fetchImpl:async(url,options)=>{
  const path=new URL(url).pathname;
  const payload=path.endsWith('/form')?{_embedded:{schema:{assignee:{type:"User",writable:true,_links:{allowedValues:{href:"/api/v3/work_packages/56/available_assignees"}}},responsible:{type:"User",writable:true,_links:{allowedValues:{href:"/api/v3/work_packages/56/available_assignees"}}}}}}
   :path.endsWith('/available_assignees')?{_embedded:{elements:[{name:"Runtime Team",_links:{self:{href:"/api/v3/users/6",title:"Runtime Team"}}}]}}
   :path.includes('/projects/')?{_embedded:{elements:[root,child]},total:2,count:2,offset:1,pageSize:100}:root;
  return {ok:true,status:200,text:async()=>JSON.stringify(payload)};
 }});
 const snapshot=await client.getRefinementDeliveryTree({recordId:55});
 assert.equal(snapshot.tree.children[0].assignee_login,"runtime-team");assert.equal(snapshot.tree.children[0].responsible_login,"runtime-team");
 assert.deepEqual(snapshot.fieldMetadata['56'].assignee_login.allowed_values,["runtime-team"]);assert.deepEqual(snapshot.fieldMetadata['56'].responsible_login.allowed_values,["runtime-team"]);
});

test("Proposal reads distinguish a proven empty page from missing collection metadata", async () => {
  const empty = { _embedded: { elements: [] }, total: 0, offset: 1, pageSize: 25, count: 0 };
  const read = data => createOpenProjectClient({
    config, requestImpl: async () => Response.json(data),
  }).listIdeas({limit:25, offset:1});
  assert.deepEqual(await read(empty), {items:[],count:0,limit:25,offset:1,total:0});
  for (const patch of [{_embedded:{}}, {total:null}, {offset:2}, {count:1}, {pageSize:50}]) {
    await assert.rejects(read({...empty, ...patch}), {statusCode:502});
  }
});

test("Proposal edits use the typed project and newest timestamp first with an ID tie-break",async()=>{
  const client=createOpenProjectClient({config,requestImpl:async input=>{
    const url=new URL(input);
    assert.equal(url.pathname,"/api/v3/projects/"+config.projectIdentifier+"/work_packages");
    assert.deepEqual(JSON.parse(url.searchParams.get("sortBy")),[["updatedAt","desc"],["id","desc"]]);
    assert.deepEqual(JSON.parse(url.searchParams.get("filters")),[{type:{operator:"=",values:[String(config.ideaTypeId)]}}]);
    return Response.json({total:0,count:0,offset:1,pageSize:100,_embedded:{elements:[]}});
  }});
  assert.deepEqual(await client.listIdeaChanges({limit:100,offset:1}),{items:[],total:0,limit:100,offset:1});
});
