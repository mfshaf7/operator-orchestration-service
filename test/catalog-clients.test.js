import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createCatalogBackendClient } from "../src/catalog/http-client.js";
import { createWgcfRepositoryReadinessClient } from "../src/catalog/wgcf-readiness-client.js";
import { instanceSourceProof } from "../test-fixtures/instance-source-authority.js";

const digest = `sha256:${"a".repeat(64)}`;
const token = "1234567890abcdef12345678";
const uri = `wgcf://receipts/repository-readiness/repository-readiness-receipt-${token}-${"a".repeat(64)}.json`;

function reference() {
  return {
    repo_name: "operator-orchestration-service",
    repo_ref: "repo://operator-orchestration-service",
    catalog_value_key: "operator-orchestration-service",
    receipt: {
      receipt_id: `repository-readiness-receipt:${token}`,
      uri,
      digest,
      issuer: "workspace-governance-control-fabric",
      target_scope: "repo:operator-orchestration-service",
      outcome: "ready",
      evaluated_at: "2026-08-26T00:00:00Z",
      generation: 1,
    },
  };
}

function readinessEnvelope() {
  return {
    receipt: {
      artifact_type: "repository_readiness_receipt",
      receipt_id: `repository-readiness-receipt:${token}`,
      generation: 1,
      subject: {
        repo_name: "operator-orchestration-service",
        repo_ref: "repo://operator-orchestration-service",
        owner_repo: "operator-orchestration-service",
        catalog_value_key: "operator-orchestration-service",
        target_scope: "repo:operator-orchestration-service",
      },
      decision: {
        outcome: "ready",
        linking_allowed: true,
        mutation_authority: "none",
        evaluated_at: "2026-08-26T00:00:00Z",
      },
      authority: { record_digest: `sha256:${"c".repeat(64)}` },
      integrity: { content_digest: digest },
      custody: { state: "durable", uri },
    },
    ledger: {
      generation: 1,
      resolution: "reused",
      state: "durable",
      ref: { uri, digest },
    },
    repository_readiness_reference: reference(),
  };
}

function authority() {
  return {
    repo_name: "operator-orchestration-service",
    repo_ref: "repo://operator-orchestration-service",
    expected_owner_repo: "operator-orchestration-service",
    catalog_value_key: "operator-orchestration-service",
    expected_authority_digest: `sha256:${"c".repeat(64)}`,
  };
}

test("WGCF repository readiness can be issued from exact current inventory authority", async () => {
  const calls = [];
  const client = createWgcfRepositoryReadinessClient({
    baseUrl: "http://wgcf.test",
    callerId: "operator-orchestration-service",
    callerSecret: "s".repeat(32),
    async fetchImpl(url, init) {
      calls.push({ url, init });
      return new Response(JSON.stringify(readinessEnvelope()), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    },
  });

  assert.deepEqual(await client.issueCurrent(authority()), reference());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://wgcf.test/v1/readiness/repositories");
  const request = JSON.parse(calls[0].init.body);
  assert.equal(request.expected_authority_digest, authority().expected_authority_digest);
  assert.equal(request.expected_owner_repo, authority().repo_name);
});

test("WGCF repository readiness rejects authority or repository substitution", async () => {
  const client = createWgcfRepositoryReadinessClient({
    baseUrl: "http://wgcf.test",
    callerId: "operator-orchestration-service",
    callerSecret: "s".repeat(32),
    async fetchImpl() {
      const substituted = readinessEnvelope();
      substituted.receipt.authority.record_digest = `sha256:${"d".repeat(64)}`;
      return new Response(JSON.stringify(substituted), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    },
  });

  await assert.rejects(
    client.issueCurrent(authority()),
    (error) => error.code === "repository_readiness_stale" && error.statusCode === 409,
  );
});

test("WGCF repository readiness is reread and reevaluated before linking", async () => {
  const calls = [];
  const client = createWgcfRepositoryReadinessClient({
    baseUrl: "http://wgcf.test",
    callerId: "operator-orchestration-service",
    callerSecret: "s".repeat(32),
    async fetchImpl(url, init) {
      calls.push({ url, init });
      return new Response(JSON.stringify(readinessEnvelope()), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    },
  });
  assert.deepEqual(await client.verifyCurrent(reference()), reference());
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, new RegExp(`${token}$`));
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].init.method, "POST");
  const reevaluation = JSON.parse(calls[1].init.body);
  assert.equal(reevaluation.expected_authority_digest, `sha256:${"c".repeat(64)}`);
  assert.equal(reevaluation.policy_scope, "delivery-catalog-owner-repo");
});

test("internal registration readiness retains the exact installation and version through issue and fresh linking", async () => {
  const proof = instanceSourceProof({ ownerRepo: authority().repo_name }).source_authority;
  const internal = Object.fromEntries(["canonical_authority", "record_ref", "policy_ref"].map(key => [key, proof[key]]));
  const input = { ...authority(), expected_authority_digest: proof.record_ref.digest, expected_instance_record: internal };
  const calls = [];
  const client = createWgcfRepositoryReadinessClient({
    baseUrl: "http://wgcf.test", callerSecret: "s".repeat(32),
    async fetchImpl(url, init) {
      calls.push({ url, init });
      const body = readinessEnvelope();
      body.receipt.authority = { record_digest: proof.record_ref.digest, record_ref: internal };
      return Response.json(body);
    },
  });
  assert.deepEqual(await client.issueCurrent(input), reference());
  assert.deepEqual(await client.verifyCurrent(reference()), reference());
  const writes = calls.filter(call => call.init.method === "POST");
  assert.equal(writes.length, 2);
  for (const call of writes) {
    const request = JSON.parse(call.init.body);
    assert.deepEqual(request.expected_instance_record, internal);
    assert.equal(request.expected_authority_digest, proof.record_ref.digest);
  }
});

test("internal readiness rejects missing, foreign or changed record evidence instead of accepting a legacy result", async () => {
  const proof = instanceSourceProof({ ownerRepo: authority().repo_name }).source_authority;
  const internal = Object.fromEntries(["canonical_authority", "record_ref", "policy_ref"].map(key => [key, proof[key]]));
  for (const mutate of [
    body => { delete body.receipt.authority.record_ref; },
    body => { body.receipt.authority.record_ref.canonical_authority.instance_id = "other-installation"; },
    body => { body.receipt.authority.record_ref.record_ref.version += 1; },
  ]) {
    const client = createWgcfRepositoryReadinessClient({
      baseUrl: "http://wgcf.test", callerSecret: "s".repeat(32),
      async fetchImpl(_url, init) {
        const body = readinessEnvelope();
        body.receipt.authority = { record_digest: proof.record_ref.digest, record_ref: structuredClone(internal) };
        if (init.method === "POST") mutate(body);
        return Response.json(body);
      },
    });
    await assert.rejects(client.issueCurrent({ ...authority(), expected_authority_digest: proof.record_ref.digest, expected_instance_record: internal }),
      error => error.code === "repository_readiness_stale" && error.statusCode === 409);
    await assert.rejects(client.verifyCurrent(reference()),
      error => error.code === "repository_readiness_stale" && error.statusCode === 409);
  }
});

test("Catalog backend client is fail-closed until its privileged route is configured", async () => {
  const client = createCatalogBackendClient({});
  await assert.rejects(
    client.project(),
    (error) => error.code === "upstream_not_configured" && error.statusCode === 503,
  );
});

test("Catalog backend client binds token, item identity, and mutation body", async () => {
  const calls = [];
  const client = createCatalogBackendClient({
    baseUrl: "http://openproject-control.test/",
    hostHeader: "openproject.internal:8080",
    token: "t".repeat(32),
    async fetchImpl(url, init) {
      calls.push({ url, init });
      return new Response(JSON.stringify({ status: "applied" }), { status: 200 });
    },
  });
  await client.mutate("owner repo", { request_id: "request-1" });
  assert.equal(
    calls[0].url,
    "http://openproject-control.test/v1/delivery-catalog/owner%20repo/mutations",
  );
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${"t".repeat(32)}`);
  assert.equal(calls[0].init.headers.Host, "openproject.internal:8080");
  assert.deepEqual(JSON.parse(calls[0].init.body), { request_id: "request-1" });
});

test("Catalog backend client enforces the response budget while streaming", async () => {
  const client = createCatalogBackendClient({
    baseUrl: "http://openproject-control.test",
    hostHeader: "openproject.internal:8080",
    token: "t".repeat(32),
    async fetchImpl() {
      return new Response("x".repeat(1_048_577), { status: 200 });
    },
  });

  await assert.rejects(
    client.project(),
    (error) => error.code === "upstream_response_oversized",
  );
});

test("Catalog backend client rejects a missing or invalid host binding", async () => {
  const configured = {
    baseUrl: "http://openproject-control.test",
    token: "t".repeat(32),
  };

  await assert.rejects(
    createCatalogBackendClient(configured).project(),
    (error) => error.code === "upstream_not_configured" && error.statusCode === 503,
  );
  await assert.rejects(
    createCatalogBackendClient({ ...configured, hostHeader: "bad\r\nhost" }).project(),
    (error) => error.code === "upstream_not_configured" && error.statusCode === 503,
  );
});

test("Catalog backend client applies the host binding through its runtime transport", async (t) => {
  let receivedHost = null;
  const server = http.createServer((request, response) => {
    receivedHost = request.headers.host;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ status: "ready" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = server.address();
  const client = createCatalogBackendClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    hostHeader: "openproject.internal:8080",
    token: "t".repeat(32),
  });

  assert.deepEqual(await client.project(), { status: "ready" });
  assert.equal(receivedHost, "openproject.internal:8080");
});
