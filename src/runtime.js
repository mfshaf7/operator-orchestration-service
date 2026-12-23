import { assertCatalogProjectionResult } from "./catalog/contracts.js";
import {createRepositoryUseReadiness} from "./repository-custody/use-readiness.js";
import { loadConfig } from "./config.js";
import path from "node:path";
import { createSavedWorkStore } from "./saved-work/store.js";
import { deliveryArtWorkStateRoot } from "./delivery-art/work-session-store.js";
import { createRepositoryOwnerBootstrapRuntime } from "./repository-owner-bootstrap/runtime.js";
import { HttpError } from "./errors.js";
import { createAuditLogger } from "./audit.js";
import { createOpenProjectClient } from "./openproject-client.js";
import { createDeliveryService } from "./delivery-service.js";
import { createDeliveryChangeService } from "./delivery-change/service.js";
import { createDeliveryCloseoutService } from "./delivery-closeout/service.js";
import { createDeliveryArtSourceExecutorClient } from "./delivery-art/source-executor.js";
import { createArchitectureSessionImpactReader } from "./delivery-art/architecture-session-impact.js";
import { createDeliveryArtArtifactService } from "./delivery-art/service.js";
import {
  createDeliveryArtArchitectureCutoverGuard,
  createDeliveryArtWorkSessionRuntime,
  createDeliveryArtWorkSessionRuntimeStore,
} from "./delivery-art/work-session-runtime.js";
import { createWgcfArtifactRegistryClient } from "./delivery-art/wgcf-client.js";
import {
  createWgcfDeliveryArtReadinessClient,
} from "./delivery-art/wgcf-readiness-client.js";
import { createIdeaService } from "./idea-service.js";
import { createApp } from "./app.js";
import { createWgcfArtReadinessClient } from "./wgcf-art-readiness-client.js";
import { createOrchestrationService } from "./orchestration/service.js";
import { createProposalWorkflowService } from "./proposal-workflow/service.js";
import { createProposalDeliveryIngressAdapter } from "./delivery-ingress/proposal-adapter.js";
import { createDeliveryIngressService } from "./delivery-ingress/service.js";
import { createPrototypeDeliveryIngressAdapter } from "./delivery-ingress/prototype-adapter.js";
import { createPrototypeDeliveryApplicationService } from "./delivery-ingress/prototype-application-service.js";
import { createLifecycleTransitionRuntime } from "./lifecycle-transition/runtime.js";
import { createWgcfPrototypeIngressReadinessClient } from "./delivery-ingress/wgcf-prototype-readiness-client.js";
import {
  createWorkDesignContextClient,
  createWorkDesignGatewayClient,
} from "./work-design/clients.js";
import { createWorkDesignService } from "./work-design/service.js";
import {
  createRefinementContextClient,
  createRefinementGatewayClient,
} from "./refinement/clients.js";
import { createRefinementService } from "./refinement/service.js";
import { createRefinementSourceAdapter } from "./refinement/source-adapter.js";
import { createRefinementTemporalAdapter } from "./refinement/temporal-adapter.js";
import { createCatalogBackendClient } from "./catalog/http-client.js";
import { catalogPrincipalBindings } from "./openproject-principal-identity.js";
import { createCatalogService } from "./catalog/service.js";
import { createMembershipService } from "./catalog/membership-service.js";
import { createWgcfRepositoryReadinessClient } from "./catalog/wgcf-readiness-client.js";
import { createRepositoryCustodyRuntime } from "./repository-custody/runtime.js";
import { createWorkspaceIntakeRuntime } from "./workspace-intake/runtime.js";
import { createWorkspaceInventoryRuntime } from "./workspace-inventory/runtime.js";
import { createRepositoryLifecycleRuntime } from "./repository-lifecycle/runtime.js";
import { createPrototypeLandingRuntime } from "./prototype-landing/runtime.js";
import { createProposalTargetRuntime } from "./proposal-target-application/runtime.js";
import { createPrototypeMaturityRuntime } from "./prototype-maturity/runtime.js";
import { createPrototypeClosureRuntime } from "./prototype-closure/runtime.js";
import { createModelProfileRequestRuntime } from "./model-profile-request/runtime.js";
import { createModelOperationsRuntime } from "./model-operations/runtime.js";
import { createProductPublicationRuntime } from "./product-publication/runtime.js";
import { createPlatformOperationRuntime } from "./platform-operation/runtime.js";
import { createWorkflowActivityService } from "./workflow-activity/service.js";
import {
  createLifecycleTransitionActivitySource,
  createOrchestrationActivitySource,
} from "./workflow-activity/sources.js";
import { createAgentConsoleRuntime } from "./agent-console/runtime.js";
import { createPrototypeAuthoringRuntime } from "./source-authoring/runtime.js";

function deriveOpenProjectRuntimeContext(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return {
      clusterDomain: null,
      host: null,
      namespace: null,
      serviceName: null,
    };
  }

  try {
    const url = new URL(baseUrl);
    const host = url.hostname;
    const parts = host.split(".").filter(Boolean);
    const svcIndex = parts.indexOf("svc");

    if (svcIndex === 2) {
      return {
        clusterDomain: parts.slice(3).join(".") || null,
        host,
        namespace: parts[1] || null,
        serviceName: parts[0] || null,
      };
    }

    return {
      clusterDomain: null,
      host,
      namespace: null,
      serviceName: null,
    };
  } catch {
    return {
      clusterDomain: null,
      host: null,
      namespace: null,
      serviceName: null,
    };
  }
}

export function createRuntime({
  env = process.env,
  fetchImpl,
  requestImpl,
  auditSink,
  prototypeClosureOwnerReaders,
  prototypeClosurePlatformClient,
} = {}) {
  const config = loadConfig(env);
  const audit = createAuditLogger({ sink: auditSink });
  const catalogBackendClient = createCatalogBackendClient({
    baseUrl: config.catalog.backendBaseUrl,
    hostHeader: config.catalog.hostHeader,
    token: config.catalog.backendToken,
  });
  const openProjectClient = createOpenProjectClient({
    config: config.openProject,
    fetchImpl,
    requestImpl,
    principalReader: config.catalog.backendBaseUrl ? async () => catalogPrincipalBindings(
      await catalogBackendClient.project(),
    ) : null,
    planningCatalogReader: async () => assertCatalogProjectionResult(await catalogBackendClient.project()),
  });
  const wgcfArtReadinessClient = config.wgcf.artReadinessBaseUrl
    ? createWgcfArtReadinessClient({
        baseUrl: config.wgcf.artReadinessBaseUrl,
        fetchImpl,
      })
    : null;
  const prototypeDeliveryIngressAdapter = createPrototypeDeliveryIngressAdapter({
    openProjectClient,
  });
  const deliveryIngressService = createDeliveryIngressService({
    adapters: {
      proposal: createProposalDeliveryIngressAdapter({ openProjectClient }),
      prototype: prototypeDeliveryIngressAdapter,
    },
  });
  const proposalWorkflowService = createProposalWorkflowService({
    overview: {
      root: env.OOS_ART_WORK_STATE_ROOT ? path.join(deliveryArtWorkStateRoot(env),"proposal-overview") : null,
      namespace: [config.openProject,config.callerAuth.callerSecrets?.["governance-operations-console"]??null],
    },
    audit,
    deliveryIngressService,
    openProjectClient,
    readRepositoryCustody: (requestId) => {
      if (!repositoryCustodyService) {
        throw new HttpError(503, "proposal_repository_custody_unavailable", "Repository custody runtime is unavailable.");
      }
      return repositoryCustodyService.project(requestId);
    },
    requireRepositoryReady: input => createRepositoryUseReadiness({catalogService, inventoryService: workspaceInventoryService, custodyService: repositoryCustodyService})(input),
  });
  const ideaService = createIdeaService({ openProjectClient, audit, verifyRepositoryForUse:proposalWorkflowService.verifyRepositoryForUse });
  const wgcfDeliveryArtReadinessClient = createWgcfDeliveryArtReadinessClient({
    baseUrl: config.wgcf.deliveryArtBaseUrl,
    callerId: config.wgcf.deliveryArtCallerId,
    callerSecret: config.wgcf.deliveryArtCallerSecret,
    fetchImpl,
  });
  const prototypeDeliveryApplicationService =
    createPrototypeDeliveryApplicationService({
      adapter: prototypeDeliveryIngressAdapter,
      audit,
      deliveryIngressService,
      readinessClient: createWgcfPrototypeIngressReadinessClient({
        baseUrl: config.wgcf.deliveryArtBaseUrl,
        callerId: config.wgcf.deliveryArtCallerId,
        callerSecret: config.wgcf.deliveryArtCallerSecret,
        fetchImpl,
      }),
    });
  const deliveryArtWorkSessionStore = createDeliveryArtWorkSessionRuntimeStore({ env });
  const sourceExecutorConfig = config.deliveryArt.workSession;
  const planSourceExecutor = sourceExecutorConfig.executorSecret && sourceExecutorConfig.executorSocketPath
    ? createDeliveryArtSourceExecutorClient({
      executorId: sourceExecutorConfig.executorId,
      secret: sourceExecutorConfig.executorSecret,
      socketPath: sourceExecutorConfig.executorSocketPath,
      requireSourceLease: true,
    })
    : null;
  const deliveryArtArtifactService = createDeliveryArtArtifactService({
    runtimeProfile: env.OOS_RUNTIME_PROFILE,
    readArchitectureSessionImpact: createArchitectureSessionImpactReader({
      store: deliveryArtWorkSessionStore,
      readPlanningFacts: input => openProjectClient.readDeliveryPlanningFacts(input),
      inspectSource: (session, { callerId, operatorId }) => {
        if (!planSourceExecutor) throw new Error("Work-session source inspection is unavailable.");
        return planSourceExecutor.executor.run({
          caller_id: callerId,
          operator_id: operatorId,
          session_id: session.session_id,
          work_item_id: session.covered_work_item_ids[0],
        }, () => planSourceExecutor.workSource.inspectPristineSession(session));
      },
    }),
    readTechnicalPlanSource: planSourceExecutor && ((input, context) => planSourceExecutor.executor.run(
      context, () => planSourceExecutor.workSource.readTechnicalPlanSource(input),
    )),
    architectureCutoverGuard: createDeliveryArtArchitectureCutoverGuard({
      store: deliveryArtWorkSessionStore,
    }),
    audit,
    callerOperatorBindings:
      config.deliveryArt.workSession.callerOperatorBindings,
    mutationAdmission: {
      admitted: config.deliveryArt.mutationEnabled,
      reason: config.deliveryArt.mutationEnabled
        ? "configured"
        : "delivery_art_runtime_activation_pending",
      writerTopology: config.deliveryArt.writerTopology,
    },
    openProjectClient,
    readinessClient: wgcfDeliveryArtReadinessClient,
    registryClient: createWgcfArtifactRegistryClient({
      baseUrl: config.wgcf.deliveryArtBaseUrl,
      callerId: config.wgcf.deliveryArtCallerId,
      callerSecret: config.wgcf.deliveryArtCallerSecret,
      fetchImpl,
    }),
  });
  const deliveryService = createDeliveryService({
    audit,
    openProjectClient,
    executionPIReader: catalogBackendClient.readExecutionPI,
    resolveDeliveryArtArtifact: deliveryArtArtifactService.resolveClosedReviewArtifact,
    workSessionStore: deliveryArtWorkSessionStore,
    wgcfArtReadinessClient,
    wgcfArtReadinessMode: config.wgcf.artReadinessMode,
    runtimeContext: {
      brokerService: {
        gitCommit: config.service.gitCommit,
        name: config.service.name,
        version: config.service.version,
      },
      deliveryProjectIdentifier: config.openProject.deliveryProjectIdentifier || null,
      openProjectRuntime: deriveOpenProjectRuntimeContext(config.openProject.baseUrl),
    },
  });
  const deliveryArtWorkSessionService = createDeliveryArtWorkSessionRuntime({
    artifactService: deliveryArtArtifactService,
    config,
    deliveryService,
    env,
    store: deliveryArtWorkSessionStore,
    sourceCredentials: Object.fromEntries(["ensureSourceCredential", "withSourceLease", "stopSourceCredential", "readSourcePreparation"].map(method => [method, args => {
      if (!platformOperationService) throw new HttpError(503, "platform_source_authority_unavailable", "The admitted Platform source authorization workflow is unavailable.");
      return platformOperationService[method](args);
    }])),
  });
  const workDesignService = createWorkDesignService({
    audit,
    contextClient: createWorkDesignContextClient({
      baseUrl: config.workDesign.contextBaseUrl,
      callerId: config.workDesign.contextCallerId,
      callerSecret: config.workDesign.contextCallerSecret,
      fetchImpl,
    }),
    contextCallerId: config.workDesign.contextCallerId,
    deliveryService,
    gatewayClient: createWorkDesignGatewayClient({
      baseUrl: config.workDesign.gatewayBaseUrl,
      fetchImpl,
    }),
    openProjectClient,
  });
  const refinementService = createRefinementService({
    audit,
    contextClient: createRefinementContextClient({
      baseUrl: config.refinement.contextBaseUrl,
      callerId: config.refinement.contextCallerId,
      callerSecret: config.refinement.contextCallerSecret,
      fetchImpl,
    }),
    contextCallerId: config.refinement.contextCallerId,
    gatewayClient: createRefinementGatewayClient({
      baseUrl: config.refinement.gatewayBaseUrl,
      fetchImpl,
    }),
    runAdapter: createRefinementTemporalAdapter({ config }),
    sourceAdapter: createRefinementSourceAdapter({ openProjectClient,
      catalogReader: () => createCatalogBackendClient({ baseUrl: config.catalog.backendBaseUrl,
        hostHeader: config.catalog.hostHeader, token: config.catalog.backendToken }).project(),
    }),
  });
  const repositoryCustodyService = createRepositoryCustodyRuntime({ audit, config: config.repositoryCustody, fetchImpl });
  const readRepositoryMetadata = repositoryCustodyService?.readMetadata;
  const workspaceInventoryService = createWorkspaceInventoryRuntime({
    audit,
    config: config.workspaceInventory,
    legacyIntakeStateRoot: config.workspaceIntake?.stateRoot,
    fetchImpl,
    readMetadata: readRepositoryMetadata,
  });
  const catalogService = createCatalogService({
    audit,
    backendClient: catalogBackendClient,
    readinessClient: createWgcfRepositoryReadinessClient({
      baseUrl: config.catalog.readinessBaseUrl,
      callerId: config.catalog.readinessCallerId,
      callerSecret: config.catalog.readinessCallerSecret,
      fetchImpl,
    }),
    repositoryAuthorityReader: workspaceInventoryService
      ? (input) => workspaceInventoryService.repositoryReadinessAuthority(input)
      : null,
  });
  const membershipService = createMembershipService({ audit, backendClient: createCatalogBackendClient({
    baseUrl: config.catalog.backendBaseUrl, hostHeader: config.catalog.hostHeader, token: config.catalog.backendToken,
  }) });
  const deliveryChangeService = createDeliveryChangeService({
    audit,
    catalogService,
    deliveryService,
    openProjectClient,
    workSessionStore: deliveryArtWorkSessionStore,
  });
  const workspaceIntakeService = createWorkspaceIntakeRuntime({
    audit,
    config: config.workspaceIntake,
    readMetadata: readRepositoryMetadata,
    sourceOwnerReadinessReader: input => {
      if (!repositoryOwnerBootstrapService) throw new HttpError(503, "source_owner_readiness_unavailable", "The actual source-owner checkout/readiness workflow is not commissioned.");
      return repositoryOwnerBootstrapService.ownerReadiness(input);
    },
    fetchImpl,
    custodySourceReader: repositoryCustodyService
      ? (requestId, options) => repositoryCustodyService.project(requestId, options)
      : null,
  });
  const lifecycleTransitionService = createLifecycleTransitionRuntime({
    audit,
    config: config.lifecycleTransition,
  });
  const prototypeLandingService = createPrototypeLandingRuntime({
    audit,
    config: config.prototypeLanding,
    fetchImpl,
  });
  const proposalTargetApplicationService = createProposalTargetRuntime({
    audit,
    config: config.proposalTargetApplication,
    fetchImpl,
    proposalWorkflowService,
  });
  const modelProfileRequestService = createModelProfileRequestRuntime({
    audit,
    config: config.modelProfileRequest,
    modelOperationsConfig: config.modelOperations, fetchImpl,
    platformOperationConfig:config.platformOperation,
  });
  const modelOperationsService = createModelOperationsRuntime({ audit, config: config.modelOperations, fetchImpl });
  const productPublicationService = createProductPublicationRuntime({
    audit,
    config: config.productPublication,
    fetchImpl,
  });
  const prototypeAuthoringService = createPrototypeAuthoringRuntime({
    config: config.deliveryArt.workSession, profile: config.prototypeLanding.profile, env,
    recordsReader: prototypeLandingService ? () => prototypeLandingService.records() : null,
    platformOperations: () => platformOperationService, fetchImpl,
  });
  const repositoryOwnerBootstrapService = createRepositoryOwnerBootstrapRuntime({
    sourceConfig: config.deliveryArt.workSession, intakeConfig: config.workspaceIntake, env, fetchImpl,
    readMetadata: readRepositoryMetadata,
    custodySourceReader: repositoryCustodyService ? (requestId, options) => repositoryCustodyService.project(requestId, options) : null,
    platformOperations: () => platformOperationService,
  });
  const platformOperationService = createPlatformOperationRuntime({
    audit,
    config: config.platformOperation,
    fetchImpl,
    projectRuntimeBindings: env.OOS_PROJECT_RUNTIME_BINDINGS_JSON,
    projectSourceOwners: { prototype: prototypeAuthoringService, delivery: deliveryArtWorkSessionService },
    sourceCredentialResolvers: {
      "repository-bootstrap": repositoryOwnerBootstrapService ? {
        prepare: args => repositoryOwnerBootstrapService.prepareSourceCredential(args),
        verify: args => repositoryOwnerBootstrapService.verifySourceCredential(args),
      } : null,
      prototype: prototypeAuthoringService ? {
        prepare: args => prototypeAuthoringService.prepareSourceCredential(args),
        verify: args => prototypeAuthoringService.verifySourceCredential(args),
      } : null,
      delivery: deliveryArtWorkSessionService ? {
        prepare: args => deliveryArtWorkSessionService.prepareSourceCredential(args),
        verify: args => deliveryArtWorkSessionService.verifySourceCredential({ ...args, subject: args.record.request.subject }),
      } : null,
    },
  });
  const prototypeMaturityService = createPrototypeMaturityRuntime({
    audit,
    config: config.prototypeMaturity,
    fetchImpl,
  });
  const prototypeClosureService = createPrototypeClosureRuntime({
    audit, config: config.prototypeClosure, fetchImpl,
    platformOperationConfig: config.platformOperation,
    ownerReaders: prototypeClosureOwnerReaders,
    platformClient: prototypeClosurePlatformClient,
    maturityStateRoot: config.prototypeMaturity.stateRoot,
    deliveryApplicationService: prototypeDeliveryApplicationService,
    artifactService: deliveryArtArtifactService,
    inventoryAuthorityRoot: config.workspaceIntake.authorityRoot,
    callerOperatorBindings: config.deliveryArt.workSession.callerOperatorBindings,
  });
  const deliveryCloseoutService = createDeliveryCloseoutService({
    audit,
    deliveryService,
    openProjectClient,
    workspaceIntakeService,
    registryReader: input => workspaceInventoryService.registry(input),
  });
  const orchestrationService = createOrchestrationService({ config });
  const workflowActivityService = createWorkflowActivityService({
    sources: [
      createLifecycleTransitionActivitySource(lifecycleTransitionService),
      createOrchestrationActivitySource(orchestrationService, {
        available: config.orchestration.runtimeEnabled,
      }),
    ],
  });
  const repositoryLifecycleService = createRepositoryLifecycleRuntime({
    audit,
    config: config.repositoryLifecycle,
    fetchImpl,
  });
  const agentConsoleService = createAgentConsoleRuntime({
    audit,
    config: config.agentConsole,
    fetchImpl,
  });
  const app = createApp({
    membershipService,
    intakeReviewRoot: env.OOS_ART_WORK_STATE_ROOT ? path.join(deliveryArtWorkStateRoot(env), "delivery-intake-requests") : null,
    intakeRoot: env.OOS_ART_WORK_STATE_ROOT ? path.join(deliveryArtWorkStateRoot(env), "delivery-intake-register") : null,
    savedWorkService: env.OOS_ART_WORK_STATE_ROOT ? createSavedWorkStore({ root: path.join(deliveryArtWorkStateRoot(env), "operator-saved-work") }) : null,
    agentConsoleService,
    audit,
    catalogService,
    config,
    deliveryArtArtifactService,
    deliveryArtWorkSessionService,
    deliveryChangeService,
    deliveryCloseoutService,
    deliveryService,
    ideaService,
    lifecycleTransitionService,
    modelProfileRequestService,
    modelOperationsService,
    openProjectClient,
    orchestrationService,
    proposalWorkflowService,
    proposalTargetApplicationService,
    productPublicationService,
    platformOperationService,
    prototypeAuthoringService,
    repositoryOwnerBootstrapService,
    prototypeLandingService,
    prototypeMaturityService,
    prototypeClosureService,
    prototypeClosureOwnerReadbackService: prototypeClosureService?.ownerReadback ?? null,
    prototypeDeliveryApplicationService,
    refinementService,
    repositoryCustodyService,
    repositoryLifecycleService,
    workspaceIntakeService,
    workspaceInventoryService,
    workDesignService,
    workflowActivityService,
  });

  return {
    agentConsoleService,
    app,
    audit,
    catalogService,
    config,
    deliveryArtArtifactService,
    deliveryArtWorkSessionService,
    deliveryChangeService,
    deliveryCloseoutService,
    deliveryService,
    ideaService,
    lifecycleTransitionService,
    modelProfileRequestService,
    modelOperationsService,
    openProjectClient,
    orchestrationService,
    platformOperationService,
    prototypeAuthoringService,
    repositoryOwnerBootstrapService,
    productPublicationService,
    prototypeLandingService,
    prototypeMaturityService,
    prototypeClosureService,
    prototypeDeliveryApplicationService,
    refinementService,
    repositoryCustodyService,
    repositoryLifecycleService,
    workspaceIntakeService,
    workDesignService,
    workflowActivityService,
  };
}
