import { createInstanceRecordReader } from "../instance-records/client.js";
import { createInstanceSourceOwnerClient } from "../instance-records/source-authority.js";
import path from "node:path";
import { deliveryArtWorkStateRoot } from "../delivery-art/work-session-store.js";
import { createDeliveryArtSourceExecutorClient } from "../delivery-art/source-executor.js";
import { createWorkspaceIntakeSourceClient } from "../workspace-intake/source-client.js";
import { createWorkspaceIntakeGitHubClient } from "../workspace-intake/provider-client.js";
import { intakeManifest } from "../workspace-intake/contracts.js";
import { isWorkspaceOperationRuntimeEnabled } from "../workspace-operation-activation.js";
import { HttpError } from "../errors.js";
import { createBootstrapSourceReader } from "./private-source-reader.js";
import { createRepositoryOwnerBootstrapPreparation } from "./preparation.js";
import { createRepositoryOwnerBootstrapStore } from "./store.js";
import { createRepositoryOwnerBootstrapService } from "./service.js";

export function createRepositoryOwnerBootstrapFacade({ service, preparations, operatorBindings }) {
  const identified = ({ callerId, ...args }) => {
    const operatorId = operatorBindings?.[callerId];
    if (!operatorId) throw new HttpError(403, "repository_owner_bootstrap_identity_forbidden", "The caller has no accountable bootstrap operator binding.");
    return { ...args, callerId, operatorId };
  };
  return {
    prepare: args => preparations.prepare(identified(args)),
    async checkControls({ callerId, input }) {
      if (!input || Object.keys(input).sort().join(",") !== "custody_request_id,owner_repo" ||
          !/^[a-z0-9][a-z0-9._-]*$/.test(input.owner_repo ?? "") ||
          !/^repository-custody-request:[A-Za-z0-9._:-]+$/.test(input.custody_request_id ?? "")) {
        throw new HttpError(400, "repository_owner_controls_selection_invalid", "Select the exact workspace repository and its custody request.");
      }
      const selection = identified({ callerId, ownerRepo: input.owner_repo, custodyRequestId: input.custody_request_id });
      const authority = await preparations.sourceAuthority(selection);
      await service.ownerReadiness({ ...selection, providerRepository: authority.provider_repository });
      return { schema_version: 1, owner_repo: input.owner_repo, custody_request_id: input.custody_request_id, ready: true };
    },
    ...Object.fromEntries(["manualChecks", "create", "list", "read", "draft", "start", "materializeExisting", "cancelUnapplied", "accept", "recover", "publish", "review", "merge", "close"]
      .map(method => [method, args => service[method](identified(args))])),
    prepareSourceCredential: args => service.prepareSourceCredential(args),
    verifySourceCredential: args => service.verifySourceCredential(args),
    ownerReadiness: args => service.ownerReadiness(identified(args)),
  };
}

// Reuse the existing source-work/Intake composition and exact Security/Platform
// tree gate. A second bootstrap enable flag or model profile is not authority.
export function createRepositoryOwnerBootstrapRuntime({ sourceConfig, intakeConfig, custodySourceReader, readMetadata, platformOperations, fetchImpl, env = process.env }) {
  if (!sourceConfig?.sourceRealization?.enabled || !sourceConfig.executorId || !sourceConfig.executorSecret || !sourceConfig.executorSocketPath ||
      !Object.keys(sourceConfig.callerOperatorBindings ?? {}).length || !intakeConfig?.enabled || typeof custodySourceReader !== "function" ||
      !isWorkspaceOperationRuntimeEnabled(intakeManifest, intakeConfig.profile)) return null;
  if (intakeConfig.profile !== "dev-integration") throw new HttpError(503, "repository_owner_bootstrap_profile_not_admitted", "Bootstrap is confined to the reviewed local dev-integration composition.");
  const legacySource = createWorkspaceIntakeSourceClient({ authorityRoot: intakeConfig.authorityRoot, python: intakeConfig.python,
    provider: createWorkspaceIntakeGitHubClient({ owner: intakeConfig.owner, repositoryId: intakeConfig.repositoryId, tokenFile: intakeConfig.tokenFile, readMetadata, fetchImpl }) });
  const instance = intakeConfig.instanceRecords;
  const sourceClient = instance?.instanceId ? createInstanceSourceOwnerClient({ enabled: instance.enabled, legacy: legacySource,
    reader: createInstanceRecordReader({ baseUrl: instance.baseUrl, instanceId: instance.instanceId,
      callerId: intakeConfig.wgcfCallerId, callerSecret: intakeConfig.wgcfCallerSecret, fetchImpl }) }) : legacySource;
  const sourceReader = createBootstrapSourceReader({ platformOperations });
  const preparations = createRepositoryOwnerBootstrapPreparation({ callerOperatorBindings: sourceConfig.callerOperatorBindings,
    custodySourceReader, intakeSourceClient: sourceClient, sourceReader });
  const service = createRepositoryOwnerBootstrapService({ callerOperatorBindings: sourceConfig.callerOperatorBindings, preparationService: preparations,
    sourceReader,
    sourceExecutor: createDeliveryArtSourceExecutorClient({ executorId: sourceConfig.executorId, secret: sourceConfig.executorSecret,
      socketPath: sourceConfig.executorSocketPath, requireSourceLease: true }), platformOperations, enabled: true,
    store: createRepositoryOwnerBootstrapStore({ root: path.join(deliveryArtWorkStateRoot(env), "repository-owner-bootstrap") }) });
  return createRepositoryOwnerBootstrapFacade({ service, preparations, operatorBindings: sourceConfig.callerOperatorBindings });
}
