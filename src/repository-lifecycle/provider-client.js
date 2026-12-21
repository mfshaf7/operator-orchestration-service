import { credentialFile, installationCredentialFile } from "../repository-custody/credential-files.js";
import { HttpError } from "../errors.js";
import { githubReadHeaders, githubReadResponse } from "../github-read.js";
import { repositoryConnections } from "../repository-custody/connections.js";
import { withRepositoryLifecycleIntegrity } from "./contracts.js";

const GITHUB_API_BASE_URL = "https://api.github.com";
const MAX_RESPONSE_BYTES = 262_144;

function configured(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function headers(token, { json = false } = {}) {
  return {
    ...githubReadHeaders(token),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

async function boundedJson(response) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new HttpError(502, "repository_provider_response_too_large", "Provider response exceeded the allowed size.");
  }
  let bytes;
  try { bytes = new Uint8Array(await response.arrayBuffer()); } catch {
    throw new HttpError(503, "repository_provider_unavailable", "Provider response could not be read.");
  }
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new HttpError(502, "repository_provider_response_too_large", "Provider response exceeded the allowed size.");
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch {
    throw new HttpError(502, "repository_provider_response_invalid", "Provider returned invalid JSON.");
  }
}

function providerError(response) {
  return new HttpError(
    response.status === 404 ? 404 : response.status === 429 || response.status >= 500 ? 503 : 502,
    response.status === 404 ? "repository_provider_not_found" : "repository_provider_unavailable",
    "Repository provider could not complete the lifecycle operation.",
  );
}

export function createGitHubRepositoryLifecycleClient({
  apiBaseUrl = GITHUB_API_BASE_URL,
  clock = () => new Date(),
  fetchImpl = globalThis.fetch,
  installationToken,
  connections,
  connectionsFile,
  installationTokenFile,
  sandbox = false,
}) {
  if (connectionsFile || installationTokenFile) {
    const fixed = { apiBaseUrl, clock, fetchImpl, sandbox };
    const baseline = createGitHubRepositoryLifecycleClient(fixed);
    return Object.fromEntries(Object.keys(baseline).map(method => [method, (...args) => {
      const currentConnections = connectionsFile ? credentialFile(connectionsFile) : connections;
      if (connectionsFile && !currentConnections) throw new HttpError(503,
        "repository_connections_invalid", "The selected GitHub connections are unavailable.");
      const current = createGitHubRepositoryLifecycleClient({ ...fixed, connections: currentConnections,
        installationToken: currentConnections ? undefined : installationTokenFile
          ? installationCredentialFile(installationTokenFile) : installationToken });
      return current[method](...args);
    }]));
  }
  let connected, connectionError;
  try { connected = repositoryConnections(connections, {clock}); } catch (error) { connectionError = error; }
  function credential(request) {
    if (connectionError) throw connectionError;
    return connected ? connected.resolveBinding("lifecycle", request.authority?.provider_credential_binding_ref, request.repository_identity.provider_repository_id) : null;
  }
  const token = request => credential(request)?.token ?? installationToken;
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  let parsed;
  try { parsed = new URL(baseUrl); } catch {
    throw new HttpError(503, "repository_provider_destination_not_admitted", "Provider destination is not admitted.");
  }
  const loopback = sandbox === true && parsed.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (baseUrl !== GITHUB_API_BASE_URL && !loopback) {
    throw new HttpError(503, "repository_provider_destination_not_admitted", "Provider destination is not admitted.");
  }

  function assertReady(request) {
    if (
      request.repository_identity.provider !== "github" ||
      !configured(token(request)) ||
      typeof fetchImpl !== "function"
    ) {
      throw new HttpError(503, "repository_provider_not_configured", "Governed lifecycle provider identity is not active.");
    }
  }

  async function providerRequest(url, options = {}) {
    try {
      if (options.method === undefined || options.method === "GET") return await githubReadResponse(fetchImpl, url, options);
      return await fetchImpl(url, { ...options, redirect: "error" });
    } catch (error) {
      if (error?.code === "github_read_throttled") throw error;
      throw new HttpError(503, "repository_provider_unavailable", "Repository provider could not be reached.");
    }
  }

  async function read(request) {
    assertReady(request);
    const id = request.repository_identity.provider_repository_id;
    const response = await providerRequest(`${baseUrl}/repositories/${encodeURIComponent(id)}`, {
      headers: headers(token(request)),
    });
    if (!response.ok) throw providerError(response);
    const body = await boundedJson(response);
    const account = credential(request);
    if (account && (body?.owner?.login?.toLowerCase() !== account.account.toLowerCase() || String(body?.owner?.id) !== account.accountId ||
        body?.owner?.type !== (account.accountType === "personal" ? "User" : "Organization"))) {
      throw new HttpError(409, "repository_provider_identity_mismatch", "The lifecycle repository belongs to a different connected GitHub account.");
    }
    if (typeof body?.archived !== "boolean" || body.disabled === true) {
      throw new HttpError(409, "repository_provider_state_unknown", "GitHub did not confirm an available repository.");
    }
    if (String(body?.id ?? "") !== id || !body?.owner?.login || !body?.name) {
      throw new HttpError(409, "repository_provider_identity_mismatch", "Provider readback does not match immutable repository identity.");
    }
    const version = String(response.headers?.get?.("etag") ?? body.updated_at ?? "").trim();
    if (!version) {
      throw new HttpError(409, "repository_provider_version_missing", "Provider readback did not include a version.");
    }
    return withRepositoryLifecycleIntegrity({
      readback_id: `repository-lifecycle-provider-readback:${request.request_id.split(":").at(-1)}`,
      observed_at: clock().toISOString(),
      repository_identity: structuredClone(request.repository_identity),
      provider_lifecycle_state: body.archived === true ? "archived" : "active",
      provider_version: version,
      coordinates: { owner: body.owner.login, name: body.name },
    });
  }

  return {
    read,
    async review(repositoryId, action) {
      const matches = connected?.projection().connections.filter(c => c.lifecycle_repository_id === repositoryId);
      if (matches?.length !== 1) throw new HttpError(409, "repository_connection_not_ready",
        "This repository needs a dedicated GitHub connection for archiving.");
      const binding = matches[0].credential_bindings.lifecycle;
      const observed = await read({
        request_id: "repository-lifecycle-request:review",
        repository_identity: {provider: "github", provider_repository_id: repositoryId},
        authority: {provider_credential_binding_ref: binding},
      });
      if (observed.provider_lifecycle_state !== (action === "archive-provider" ? "active" : "archived")) {
        throw new HttpError(409, "repository_lifecycle_state_stale", "GitHub status changed. Reopen the repository.");
      }
      return {observed, binding};
    },
    async setArchived(request, archived) {
      const before = await read(request);
      if (before.provider_version !== request.current_state.provider_version ||
          before.provider_lifecycle_state !== request.current_state.provider_lifecycle_state ||
          request.target.provider_lifecycle_state !== (archived ? "archived" : "active") ||
          archived !== (request.action === "archive-provider")) {
        throw new HttpError(409, "repository_lifecycle_state_stale", "GitHub changed after review. Review the action again.");
      }
      const response = await providerRequest(
        `${baseUrl}/repos/${encodeURIComponent(before.coordinates.owner)}/${encodeURIComponent(before.coordinates.name)}`,
        {
          method: "PATCH",
          headers: headers(token(request), { json: true }),
          body: JSON.stringify({ archived }),
        },
      );
      if (!response.ok) throw providerError(response);
      const acknowledged = await boundedJson(response);
      if (String(acknowledged?.id ?? "") !== request.repository_identity.provider_repository_id) {
        throw new HttpError(409, "repository_provider_identity_mismatch", "Provider acknowledgement changed repository identity.");
      }
      return read(request);
    },
  };
}
