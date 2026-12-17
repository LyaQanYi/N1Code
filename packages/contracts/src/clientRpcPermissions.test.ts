import { describe, expect, it } from "vite-plus/test";
import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
} from "./auth.ts";
import { CommandId, ProjectId, ThreadId, TurnItemId } from "./baseSchemas.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import { SecretProviderId } from "./secretReference.ts";

// Read-only queries and passive subscriptions that intentionally stay outside CLIENT_GUARDED_RPC_SCOPES.
const READ_ONLY_OR_SUBSCRIPTION_RPCS = new Set<string>([
  WS_METHODS.issuesList,
  WS_METHODS.issuesDetail,
  WS_METHODS.issuesComments,
  WS_METHODS.issuesTemplates,
  WS_METHODS.issuesCandidates,
  WS_METHODS.issuesLinkedThreads,
  WS_METHODS.issueTrackersList,
  WS_METHODS.serverProbe,
  WS_METHODS.serverGetConfig,
  WS_METHODS.toolsList,
  WS_METHODS.toolsAgentMcpServers,
  WS_METHODS.chatGptHandoffSubscribe,
  WS_METHODS.providerAuthSubscribe,
  WS_METHODS.providerInstallSubscribe,
  WS_METHODS.serverGetNpmRelease,
  WS_METHODS.serverGetStorageCleanupReport,
  WS_METHODS.serverGetDatabaseStorage,
  WS_METHODS.serverGetSettings,
  WS_METHODS.peerLinksList,
  WS_METHODS.peerLinksNames,
  WS_METHODS.threadHandoffOptions,
  WS_METHODS.peerLinksSubscribeThread,
  WS_METHODS.peerLinksThreadHistoryPage,
  WS_METHODS.peerLinksThreadItem,
  WS_METHODS.serverDiscoverSourceControl,
  WS_METHODS.serverSearchAcpRegistry,
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverListAcpRegistryProviders,
  WS_METHODS.serverGetProviderRuntimeModeLimits,
  WS_METHODS.serverGetTraceDiagnostics,
  WS_METHODS.serverGetProcessDiagnostics,
  WS_METHODS.serverGetHostResources,
  WS_METHODS.serverGetProcessResourceHistory,
  WS_METHODS.serverGetResourceTelemetryHistory,
  WS_METHODS.serverGetUsageSummary,
  WS_METHODS.serverRefreshUsageRates,
  WS_METHODS.workflowsSubscribe,
  WS_METHODS.workflowsCounts,
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAbout,
  WS_METHODS.workflowsGetDefinition,
  WS_METHODS.scheduledTasksSubscribe,
  WS_METHODS.scheduledTasksListWebhookDeliveries,
  WS_METHODS.scheduledTasksGetWebhookDelivery,
  WS_METHODS.serverReportClientActivity,
  WS_METHODS.cloudGetRelayClientStatus,
  WS_METHODS.pullRequestsList,
  WS_METHODS.pullRequestsListStats,
  WS_METHODS.pullRequestsFilterOptions,
  WS_METHODS.pullRequestsSummary,
  WS_METHODS.pullRequestsRouting,
  WS_METHODS.pullRequestsRoutingIdentity,
  WS_METHODS.pullRequestsStack,
  WS_METHODS.pullRequestsLinkedThreads,
  WS_METHODS.pullRequestsDetail,
  WS_METHODS.pullRequestsPreview,
  WS_METHODS.pullRequestsChecks,
  WS_METHODS.pullRequestsActivity,
  WS_METHODS.pullRequestsReviewGuide,
  WS_METHODS.pullRequestsThreadComments,
  WS_METHODS.pullRequestsDiffFileContents,
  WS_METHODS.pullRequestsFilesViewed,
  WS_METHODS.pullRequestsChangeBreakdown,
  WS_METHODS.pullRequestsInvalidate,
  WS_METHODS.pullRequestsReportState,
  WS_METHODS.pullRequestsSubscribeRefreshes,
  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
  WS_METHODS.pullRequestsReviewerCandidates,
  WS_METHODS.pullRequestsLabelCandidates,
  WS_METHODS.sourceControlLookupRepository,
  WS_METHODS.sourceControlAppAccess,
  WS_METHODS.sourceControlStarred,
  WS_METHODS.subscribeProjectClones,
  WS_METHODS.projectsListEntries,
  WS_METHODS.projectsListIgnoredFiles,
  WS_METHODS.projectsReadFile,
  WS_METHODS.projectsResolveConfig,
  WS_METHODS.projectsSearchContents,
  WS_METHODS.projectsSearchEntries,
  WS_METHODS.filesystemBrowse,
  WS_METHODS.workspaceListFolders,
  WS_METHODS.workspaceScanFolders,
  WS_METHODS.workspaceTaskFolder,
  WS_METHODS.workspaceLayoutCommands,
  WS_METHODS.filesystemGetMetadata,
  WS_METHODS.agentSessionsScan,
  WS_METHODS.assetsCreateUrl,
  WS_METHODS.mcpAppsToolInfo,
  WS_METHODS.mcpAppsReadResource,
  WS_METHODS.mcpGatewayServers,
  WS_METHODS.mcpServerIcons,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.vcsRefreshBranch,
  WS_METHODS.subscribeWorktreeSetup,
  WS_METHODS.vcsRefreshStatus,
  WS_METHODS.gitResolvePullRequest,
  WS_METHODS.vcsListRefs,
  WS_METHODS.reviewGetBranchCommits,
  WS_METHODS.reviewGetDiffPreview,
  WS_METHODS.reviewGetDiffFileContents,
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalObserve,
  WS_METHODS.subscribeTerminalMetadata,
  WS_METHODS.previewList,
  WS_METHODS.subscribePreviewEvents,
  WS_METHODS.subscribeHtmlPreviewTheme,
  WS_METHODS.subscribeDiscoveredLocalServers,
  WS_METHODS.deviceList,
  WS_METHODS.deviceEasAccount,
  WS_METHODS.deviceSimlockIdentity,
  WS_METHODS.deviceDetail,
  WS_METHODS.subscribeDeviceState,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.subscribeAuthAccess,
  WS_METHODS.subscribeResourceTelemetry,
  ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
  ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
  ORCHESTRATION_V2_WS_METHODS.getTurnItem,
  ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  ORCHESTRATION_V2_WS_METHODS.searchThreads,
  ORCHESTRATION_V2_WS_METHODS.searchThread,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
]);

// Explicitly exempt mutating pipelines enforced authoritatively on the server.
const EXEMPT_MUTATING_RPCS = new Set<string>([
  // Dispatched through operations/commands.ts + threadCommands.ts (non-RpcCommand pipeline).
  ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ORCHESTRATION_V2_WS_METHODS.launchThread,
  WS_METHODS.assetsPersistChatAttachments,
  // Dormant cloud-relay install stream hard-disabled in pure-local builds.
  WS_METHODS.cloudInstallRelayClient,
]);

describe("CLIENT_GUARDED_RPC_SCOPES completeness", () => {
  it("classifies every WsRpcGroup method as either guarded or explicitly allowlisted without overlap", () => {
    const guarded = new Set<string>(Object.keys(CLIENT_GUARDED_RPC_SCOPES));
    const allowlisted = new Set<string>([
      ...READ_ONLY_OR_SUBSCRIPTION_RPCS,
      ...EXEMPT_MUTATING_RPCS,
    ]);
    const allMethods = new Set<string>(WsRpcGroup.requests.keys());

    const overlap = [...guarded].filter((method) => allowlisted.has(method));
    expect(overlap).toEqual([]);

    const missing = [...allMethods].filter(
      (method) => !guarded.has(method) && !allowlisted.has(method),
    );
    expect(missing).toEqual([]);

    const stale = [...guarded, ...allowlisted].filter((method) => !allMethods.has(method));
    expect(stale).toEqual([]);
  });

  it("enforces required scopes for previously unguarded mutating RPCs", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.projectsWriteFile, undefined)).toEqual([
      AuthFilesystemWriteScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.terminalWrite, undefined)).toEqual([
      AuthTerminalOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.previewOpen, undefined)).toEqual([
      AuthPreviewOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverSignalProcess, undefined)).toEqual([
      AuthEnvironmentMaintainScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateServer, undefined)).toEqual([
      AuthEnvironmentMaintainScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.secretsAnswerRequest, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.projectsMutate, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, undefined)).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverRetryResourceTelemetry, undefined)).toEqual([
      AuthEnvironmentMaintainScope,
      AuthDiagnosticsReadScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.serverRefreshProviders, undefined)).toEqual([
      AuthOrchestrationReadScope,
    ]);
  });

  it("escalates dynamic client scopes for settings, project scripts, and secret references", () => {
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId: ProviderInstanceId.make("codex-2"),
          instance: { driver: ProviderDriverKind.make("codex") },
        },
      }),
    ).toEqual([AuthProvidersManageScope]);

    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: {
          defaultProjectScripts: [
            {
              id: "test",
              name: "Test",
              command: "pnpm test",
              icon: "play",
              runOnWorktreeCreate: false,
            },
          ],
        },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthOrchestrationOperateScope]);

    expect(
      clientRpcRequiredScopes(WS_METHODS.projectsMutate, {
        type: "project.update",
        commandId: CommandId.make("cmd-1"),
        projectId: ProjectId.make("proj-1"),
        scripts: [
          { id: "dev", name: "Dev", command: "pnpm dev", icon: "play", runOnWorktreeCreate: false },
        ],
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthSettingsWriteScope]);

    expect(
      clientRpcRequiredScopes(WS_METHODS.secretsAnswerRequest, {
        threadId: ThreadId.make("thread-1"),
        turnItemId: TurnItemId.make("item-1"),
        answer: {
          type: "reference",
          reference: {
            provider: SecretProviderId.make("env"),
            reference: "MY_SECRET",
          },
        },
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthProvidersManageScope]);

    expect(
      clientRpcRequiredScopes(WS_METHODS.secretsAnswerRequest, {
        threadId: ThreadId.make("thread-1"),
        turnItemId: TurnItemId.make("item-1"),
        answer: { type: "decline" },
      }),
    ).toEqual([AuthOrchestrationOperateScope]);

    expect(
      clientRpcRequiredScopes(WS_METHODS.serverListTextGeneratorModels, {
        provider: "openai",
        apiKey: {
          provider: SecretProviderId.make("env"),
          reference: "OPENAI_API_KEY",
        },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });
});
