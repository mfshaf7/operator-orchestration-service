import { HttpError } from "../errors.js";
import { repositoryLifecycleRuntimeActivation } from "./contracts.js";
import { createGitHubRepositoryLifecycleClient } from "./provider-client.js";
import { createRepositoryLifecycleService } from "./service.js";
import { createRepositoryLifecycleStore } from "./store.js";
import { createWgcfRepositoryLifecycleClient } from "./wgcf-client.js";

export function approvedLifecycleSource(activation) {
  const review = activation?.security_review;
  return activation?.enabled === true && activation.allowed_runtime_profile === "dev-integration" &&
    Array.isArray(activation.active_capabilities) && activation.active_capabilities.length === 2 &&
    activation.active_capabilities[0] === "archive-provider" && activation.active_capabilities[1] === "unarchive-provider" &&
    review?.repo === "security-architecture" && review.decision === "approved-with-findings" &&
    review.path === "docs/reviews/components/2026-12-21-repository-lifecycle.md" &&
    /^[a-f0-9]{40}$/.test(review.commit) && /^[a-f0-9]{64}$/.test(review.content_sha256);
}

export function createRepositoryLifecycleRuntime({ audit, config, fetchImpl } = {}) {
  if (!config?.enabled) {
    if (!config?.historyEnabled) return null;
    const {project, projectRepository} = createRepositoryLifecycleService({
      store: createRepositoryLifecycleStore({root: config.stateRoot, readOnly: true}),
    });
    return {project, projectRepository};
  }
  if (!approvedLifecycleSource(repositoryLifecycleRuntimeActivation())) {
    throw new HttpError(
      503,
      "repository_lifecycle_runtime_not_activated",
      "Repository lifecycle runtime activation has not been approved.",
    );
  }
  if (config.profile !== "dev-integration" || !config.stateRoot || config.providerSandbox) {
    throw new HttpError(503, "repository_lifecycle_runtime_not_admitted",
      "Archive actions require a reviewed local deployment and persistent history storage.");
  }
  if (!config.providerConnectionsFile) {
    throw new HttpError(503, "repository_connection_not_ready",
      "Select a repository connection with dedicated archive access.");
  }
  return createRepositoryLifecycleService({
    audit,
    providerClient: createGitHubRepositoryLifecycleClient({
      apiBaseUrl: config.providerApiBaseUrl,
      fetchImpl,
      connectionsFile: config.providerConnectionsFile,
    }),
    readinessClient: createWgcfRepositoryLifecycleClient({
      baseUrl: config.wgcfBaseUrl,
      callerId: config.wgcfCallerId,
      callerSecret: config.wgcfCallerSecret,
      fetchImpl,
    }),
    store: createRepositoryLifecycleStore({ root: config.stateRoot }),
  });
}
