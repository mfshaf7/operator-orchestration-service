import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import http from "node:http";
import test from "node:test";

import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { WorkDesignServiceError } from "../src/work-design/service.js";

function config() {
  return loadConfig({
    CALLER_ALLOWED_IDS: "governance-operations-console,wgcf",
    CALLER_AUTH_SHARED_SECRET: "test-secret",
  });
}

async function executeRequest(app, {
  body = null,
  callerId = "governance-operations-console",
  method = "POST",
  url,
}) {
  const request = body === null
    ? Readable.from([])
    : Readable.from([Buffer.from(JSON.stringify(body))]);
  request.method = method;
  request.url = url;
  request.headers = {
    "x-oos-caller-id": callerId,
    "x-oos-caller-secret": "test-secret",
  };
  if (body !== null) request.headers["content-type"] = "application/json";
  let statusCode = 200;
  let responseBody = "";
  const response = Object.assign(new EventEmitter(), {
    end(chunk = "") {
      responseBody += chunk;
    },
    writeHead(code) {
      statusCode = code;
    },
  });
  await app(request, response);
  return {
    body: responseBody ? JSON.parse(responseBody) : null,
    statusCode,
  };
}

function appWith(workDesignService) {
  return createApp({
    config: config(),
    deliveryService: {},
    ideaService: {},
    openProjectClient: {},
    workDesignService,
  });
}

test("Work Design HTTP routes preserve package identity and caller identity", async () => {
  const calls = [];
  const app = appWith({
    async assist(input) {
      calls.push({ operation: "assist", ...input });
      return { status: "ready" };
    },
    async apply(input) {
      calls.push({ operation: "apply", ...input });
      return { status: "applied" };
    },
    async project(input) {
      calls.push({ operation: "project", ...input });
      return { state: "not-applied" };
    },
  });

  const projection = await executeRequest(app, {
    method: "GET",
    url: "/v1/delivery-work-design/delivery-package%3A908/projection?source_ref=openproject%3A%2F%2Fwork_packages%2F908",
  });

  const assist = await executeRequest(app, {
    body: { correlation_id: "correlation-1" },
    url: "/v1/delivery-work-design/delivery-package%3A908/assist",
  });
  const apply = await executeRequest(app, {
    body: { correlation_id: "correlation-2" },
    url: "/v1/delivery-work-design/delivery-package%3A908/apply",
  });

  assert.equal(projection.statusCode, 200);
  assert.equal(assist.statusCode, 200);
  assert.equal(apply.statusCode, 200);
  assert.equal(calls[0].operation, "project");
  assert.equal(calls[0].packageId, "delivery-package:908");
  assert.equal(calls[0].sourceRef, "openproject://work_packages/908");
  assert.equal(calls[0].callerId, "governance-operations-console");
  assert.equal(calls[1].packageId, "delivery-package:908");
  assert.equal(calls[2].packageId, "delivery-package:908");
});

test("closing the real advice connection cancels downstream waiting without applying anything", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const apply = t.mock.fn();
  const abort = t.mock.fn();
  const app = appWith({ apply, async assist({ signal }) {
    await new Promise(resolve => {
      signal.addEventListener("abort", () => { abort(); resolve(); }, { once: true });
      started.resolve();
    });
    return { status: "ready" };
  } });
  const server = http.createServer((req, res) => {
    const end = t.mock.method(res, "end");
    app(req, res).then(() => finished.resolve(end), finished.reject);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const request = http.request(`http://127.0.0.1:${server.address().port}/v1/delivery-work-design/package-1/assist`, {
    method: "POST", headers: { "content-type": "application/json", "x-oos-caller-id": "governance-operations-console", "x-oos-caller-secret": "test-secret" },
  });
  request.on("error", error => started.reject(error));
  request.end(JSON.stringify({ correlation_id: "cancel-1" }));
  await started.promise;
  request.destroy();
  const end = await finished.promise;
  assert.equal(abort.mock.callCount(), 1);
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 0);
});

test("Work Design projection requires a source reference", async () => {
  const app = appWith({
    async project() {
      throw new Error("project must not be called");
    },
  });
  const response = await executeRequest(app, {
    method: "GET",
    url: "/v1/delivery-work-design/delivery-package%3A908/projection",
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "request_invalid");
});

test("Work Design HTTP apply preserves existing mutation authority", async () => {
  const app = appWith({
    async apply() {
      throw new Error("apply must not be called");
    },
  });
  const response = await executeRequest(app, {
    body: {},
    callerId: "wgcf",
    url: "/v1/delivery-work-design/package-1/apply",
  });

  assert.equal(response.statusCode, 403);
  assert.equal(response.body.error, "caller_recommendation_only");
});

test("Work Design HTTP routes emit the bounded workflow error contract", async () => {
  const app = appWith({
    async assist({ request }) {
      throw new WorkDesignServiceError(
        "ai_profile_inactive",
        "The governed Work Design profile is not active.",
        {
          auditRef: "local-ledger:denied-1",
          correlationId: request.correlation_id,
          statusCode: 503,
        },
      );
    },
  });
  const response = await executeRequest(app, {
    body: { correlation_id: "correlation-1" },
    url: "/v1/delivery-work-design/package-1/assist",
  });

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.schema_version, 1);
  assert.equal(response.body.correlation_id, "correlation-1");
  assert.equal(response.body.code, "ai_profile_inactive");
  assert.equal(response.body.audit_ref, "local-ledger:denied-1");
  assert.equal(response.body.receipt_ref, null);
});
