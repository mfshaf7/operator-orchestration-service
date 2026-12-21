import assert from "node:assert/strict";
import test from "node:test";

import { createGitHubRepositoryProviderClient } from "../src/repository-custody/provider-client.js";
import { createWgcfRepositoryCustodyClient } from "../src/repository-custody/wgcf-client.js";
import {
  custodyRequest,
  decisionEnvelope,
  provisionDecision,
  provisionRequest,
  provisionReadback,
  TEST_CLOCK,
} from "../test-fixtures/repository-custody.js";

function githubRepositoryBody(request, overrides = {}) {
  return {
    id: 987654321,
    node_id: "R_kgDOProvisioned",
    owner: { login: request.target.owner },
    name: request.target.name,
    html_url: `https://github.com/${request.target.owner}/${request.target.name}`,
    default_branch: "main",
    visibility: request.provisioning.visibility,
    archived: false,
    updated_at: TEST_CLOCK().toISOString(),
    description: request.provisioning.description,
    has_issues: request.provisioning.features.issues,
    has_projects: request.provisioning.features.projects,
    has_wiki: request.provisioning.features.wiki,
    has_discussions: request.provisioning.features.discussions,
    allow_squash_merge: request.provisioning.merge_policy.allow_squash_merge,
    allow_merge_commit: request.provisioning.merge_policy.allow_merge_commit,
    allow_rebase_merge: request.provisioning.merge_policy.allow_rebase_merge,
    delete_branch_on_merge: request.provisioning.merge_policy.delete_branch_on_merge,
    ...overrides,
  };
}

test("WGCF custody client issues and rereads one exact durable decision", async () => {
  const request = custodyRequest();
  const issued = decisionEnvelope(request);
  const current = structuredClone(issued);
  current.ledger.resolution = "read";
  const responses = [issued, current];
  const calls = [];
  const client = createWgcfRepositoryCustodyClient({
    baseUrl: "http://wgcf.local",
    callerSecret: "s".repeat(32),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify(responses.shift()), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    },
  });
  const result = await client.evaluate(request);
  assert.equal(result.decision.outcome, "allowed");
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/v1\/readiness\/repository-custody\/0123456789abcdef01234567$/);
  assert.equal(calls[0].options.headers["x-wgcf-caller-id"], "operator-orchestration-service");
});

test("provider client resolves immutable identity with application credential", async () => {
  const request = custodyRequest();
  const calls = [];
  const client = createGitHubRepositoryProviderClient({
    clock: TEST_CLOCK,
    readInstallationToken: "read-installation-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: 123456789,
        node_id: "R_kgDOExample",
        owner: { login: "example-owner" },
        name: "example-repository",
        html_url: "https://github.com/example-owner/example-repository",
        default_branch: "main",
        visibility: "private",
        archived: false,
        updated_at: TEST_CLOCK().toISOString(),
      }), {
        headers: { etag: "etag-1" },
        status: 200,
      });
    },
  });
  const readback = await client.read(request);
  assert.equal(readback.repository_identity.provider_repository_id, "123456789");
  assert.match(calls[0].url, /\/repositories\/123456789$/);
  assert.equal(calls[0].options.headers.Authorization, "Bearer read-installation-token");
  assert.equal(calls[0].options.redirect, "error");
});

test("provider client creates with exact approved settings and verifies separate readback", async () => {
  const request = provisionRequest();
  const decision = provisionDecision(request);
  const calls = [];
  const responses = [
    new Response(JSON.stringify(githubRepositoryBody(request)), { status: 201 }),
    new Response(JSON.stringify(githubRepositoryBody(request)), {
      headers: { etag: "etag-provisioned" },
      status: 200,
    }),
    new Response(JSON.stringify({ name: "README.md" }), { status: 200 }),
  ];
  const client = createGitHubRepositoryProviderClient({
    clock: TEST_CLOCK,
    provisioningInstallationToken: "provisioning-installation-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return responses.shift();
    },
  });

  const acknowledgement = await client.create(request, decision.approved_provisioning);
  const readback = await client.read(request, {
    providerRepositoryId: acknowledgement.providerRepositoryId,
  });

  assert.deepEqual(acknowledgement, { providerRepositoryId: "987654321" });
  assert.match(calls[0].url, /\/orgs\/example-organization\/repos$/);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(
    calls[0].options.headers.Authorization,
    "Bearer provisioning-installation-token",
  );
  assert.ok(calls.every(({ options }) => options.redirect === "error"));
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    name: request.target.name,
    description: request.provisioning.description,
    visibility: "private",
    auto_init: true,
    has_issues: true,
    has_projects: false,
    has_wiki: false,
    has_discussions: false,
    allow_squash_merge: true,
    allow_merge_commit: false,
    allow_rebase_merge: false,
    delete_branch_on_merge: true,
  });
  assert.match(calls[1].url, /\/repositories\/987654321$/);
  assert.match(calls[2].url, /\/repos\/example-organization\/example-repository\/readme$/);
  assert.equal(readback.action, "provision-new");
  assert.deepEqual(readback.applied_provisioning.settings, request.provisioning);
  assert.equal("delete" in client, false);
});

test("provider client reports a missing canonical repository without mutation", async () => {
  const request = provisionRequest();
  const calls = [];
  const client = createGitHubRepositoryProviderClient({
    provisioningInstallationToken: "provisioning-installation-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response("", { status: 404 });
    },
  });

  assert.equal(await client.find(request), null);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/repos\/example-organization\/example-repository$/);
  assert.equal(calls[0].options.method, "GET");
});

test("baseline completion uses only the provisioning identity and exact mutable settings", async () => {
  const request = provisionRequest();
  const approved = provisionDecision(request).approved_provisioning;
  const calls = [];
  const client = createGitHubRepositoryProviderClient({
    provisioningInstallationToken: "provisioning-only",
    readInstallationToken: "read-only-never-used",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify(githubRepositoryBody(request)), { status: 200 });
    },
  });
  await client.applyApprovedSettings(request, approved, provisionReadback(request));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/repos/example-organization/example-repository");
  assert.equal(calls[0].options.method, "PATCH");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.headers.Authorization, "Bearer provisioning-only");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.delete_branch_on_merge, true);
  assert.equal(body.allow_merge_commit, false);
  assert.equal(body.allow_rebase_merge, false);
  assert.equal(body.visibility, "private");
  assert.equal("name" in body, false);
  assert.equal("owner" in body, false);
  assert.equal("auto_init" in body, false);
  assert.equal("archived" in body, false);
  await assert.rejects(client.applyApprovedSettings(request, approved,
    provisionReadback(request, { canonical_owner: "another-owner" })),
  error => error.code === "repository_provider_identity_mismatch");
  assert.equal(calls.length, 1);
});

test("settings access denial is bounded nonretryable failure and never borrows another identity", async () => {
  const request = provisionRequest();
  let calls = 0;
  const client = createGitHubRepositoryProviderClient({
    provisioningInstallationToken: "provisioning-only",
    readInstallationToken: "not-a-fallback",
    fetchImpl: async () => { calls += 1; return new Response("private provider diagnostic", { status: 403 }); },
  });
  await assert.rejects(client.applyApprovedSettings(request, provisionDecision(request).approved_provisioning,
    provisionReadback(request)), error => error.statusCode === 403 &&
      error.code === "repository_provider_access_denied" && !error.message.includes("private provider diagnostic"));
  assert.equal(calls, 1);
});

test("provider client rejects a GraphQL node id substituted for the REST repository id", async () => {
  const client = createGitHubRepositoryProviderClient({
    readInstallationToken: "read-installation-token",
    fetchImpl: async () => new Response(JSON.stringify({
      id: 987654321,
      node_id: "123456789",
      owner: { login: "example-owner" },
      name: "example-repository",
      html_url: "https://github.com/example-owner/example-repository",
      default_branch: "main",
      visibility: "private",
      archived: false,
      updated_at: TEST_CLOCK().toISOString(),
    }), { status: 200 }),
  });
  await assert.rejects(
    client.read(custodyRequest()),
    (error) => error.code === "repository_provider_identity_mismatch",
  );
});

test("provider client fails closed without the action-specific application identity", async () => {
  const client = createGitHubRepositoryProviderClient({
    provisioningInstallationToken: "provisioning-installation-token",
    readInstallationToken: "",
  });
  await assert.rejects(
    client.read(custodyRequest()),
    (error) => error.code === "repository_provider_not_configured",
  );
});

test("provider client denies unadmitted destinations and permits explicit loopback sandbox", () => {
  assert.throws(
    () => createGitHubRepositoryProviderClient({
      apiBaseUrl: "https://github.example",
      readInstallationToken: "read-installation-token",
    }),
    (error) => error.code === "repository_provider_destination_not_admitted",
  );
  assert.doesNotThrow(() => createGitHubRepositoryProviderClient({
    apiBaseUrl: "http://127.0.0.1:8080",
    readInstallationToken: "read-installation-token",
    sandbox: true,
  }));
});

test("provider client rejects unsupported and oversized provider responses", async () => {
  const unsupported = custodyRequest({
    target: {
      provider: "gitlab",
      provider_host: "gitlab.com",
      owner: "example-owner",
      name: "example-repository",
      provider_repository_id: "project-1",
    },
  });
  const client = createGitHubRepositoryProviderClient({
    readInstallationToken: "read-installation-token",
    fetchImpl: async () => { throw new Error("must not call provider"); },
  });
  await assert.rejects(
    client.read(unsupported),
    (error) => error.code === "repository_provider_not_supported",
  );

  const oversized = createGitHubRepositoryProviderClient({
    readInstallationToken: "read-installation-token",
    fetchImpl: async () => new Response("{}", {
      headers: { "content-length": "300000" },
      status: 200,
    }),
  });
  await assert.rejects(
    oversized.read(custodyRequest()),
    (error) => error.code === "repository_provider_response_too_large",
  );
});

test("organization metadata reader covers a later repository with unchanged credentials and no per-repository setup",async()=>{
 const calls=[],repositories=new Map([["existing",123456789]]);
 const client=createGitHubRepositoryProviderClient({readAccount:"example-org",readInstallationToken:"org-metadata-token",provisioningInstallationToken:"must-not-be-used",
  fetchImpl:async(url,init)=>{calls.push({url,init});const name=new URL(url).pathname.split('/').at(-1);return Response.json({id:repositories.get(name),owner:{login:'example-org'},name,html_url:`https://github.com/example-org/${name}`,visibility:'private',archived:false});}});
 assert.equal((await client.lookup({owner:'example-org',name:'existing'})).provider_repository_id,'123456789');
 // The next repository appears after connection setup. No client, token,
 // configuration, installation selection or grant is changed for the lookup.
 repositories.set('new-project',987654321);
 assert.equal((await client.lookup({owner:'example-org',name:'new-project'})).provider_repository_id,'987654321');
 await assert.rejects(client.lookup({owner:'different-org',name:'private-project'}),{code:'repository_provider_owner_not_admitted'});
 assert.equal(calls.length,2);
 for(const {init} of calls){assert.equal(init.method,'GET');assert.equal(init.headers.Authorization,'Bearer org-metadata-token');}
});

test('organization scope rejects foreign immutable-ID readback and malformed configuration',async()=>{
 assert.throws(()=>createGitHubRepositoryProviderClient({readAccount:'org/path'}),{code:'repository_provider_account_invalid'});
 const client=createGitHubRepositoryProviderClient({readAccount:'example-org',readInstallationToken:'metadata-token',
  fetchImpl:async()=>Response.json({id:123456789,owner:{login:'other-owner'},name:'repo',html_url:'https://github.com/other-owner/repo',default_branch:'main'})});
 await assert.rejects(client.read(custodyRequest()),{code:'repository_provider_owner_not_admitted'});
});

test("repository coordinate lookup uses read identity and GET only without claiming custody",async()=>{
 const calls=[];
 const client=createGitHubRepositoryProviderClient({clock:TEST_CLOCK,readInstallationToken:"read-only-token",provisioningInstallationToken:"create-token",
  fetchImpl:async(url,init)=>{calls.push({url,init});return Response.json({id:123456789,owner:{login:"example-org"},name:"manual-source",html_url:"https://github.com/example-org/manual-source",visibility:"private",archived:false});}});
 const result=await client.lookup({owner:"example-org",name:"manual-source"});
 assert.equal(result.provider_repository_id,"123456789");assert.equal(result.canonical_url,"https://github.com/example-org/manual-source");
 assert.equal(calls.length,1);assert.equal(calls[0].init.method,"GET");assert.equal(calls[0].init.redirect,"error");
 assert.equal(calls[0].init.headers.Authorization,"Bearer read-only-token");assert.doesNotMatch(JSON.stringify(result),/token|receipt|approved/);
 for(const input of [{owner:"https://bad.test",name:"repo"},{owner:"org",name:"../repo"},{owner:"org",name:"repo.git"}])
  await assert.rejects(client.lookup(input),{code:"repository_provider_lookup_invalid"});
 assert.equal(calls.length,1);
});
for (const [failure, code] of [
  ["foreign-id", "repository_provider_identity_mismatch"],
  ["redirected-owner", "repository_provider_identity_mismatch"],
  ["unsafe-url", "repository_provider_identity_mismatch"],
  ["oversized", "repository_provider_response_too_large"],
  ["denied", "repository_provider_access_denied"],
  ["not-found", "repository_provider_not_found"],
]) {
 test(`repository lookup rejects ${failure} metadata`,async()=>{
  const body={id:123456789,owner:{login:"example-org"},name:"manual-source",html_url:"https://github.com/example-org/manual-source",visibility:"private"};
  if(failure==="foreign-id")body.id="R_graphql";
  if(failure==="redirected-owner")body.owner.login="other-org";
  if(failure==="unsafe-url")body.html_url="https://other.test/repo";
  const client=createGitHubRepositoryProviderClient({readInstallationToken:"read-only-token",fetchImpl:async()=>failure==="oversized"?
    new Response("x",{headers:{"content-length":"262145"}}):Response.json(body,{status:failure==="denied"?403:failure==="not-found"?404:200})});
  await assert.rejects(client.lookup({owner:"example-org",name:"manual-source"}), { code });
 });
}
