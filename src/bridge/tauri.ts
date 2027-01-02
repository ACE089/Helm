import { Channel, invoke as invokeNative } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { localizeBackendError, localizeBackendMessage } from "./localize";
import type {
  AgentConfigApplyRequest,
  AgentConfigPreview,
  AgentConfigScope,
  AgentConfigStatus,
  AgentLoginStartResult,
  ApprovalRequest,
  ApprovalResponseRequest,
  ApprovalResponseResult,
  ApprovalStatus,
  CloudHost,
  CloudHostInput,
  CloudHostPatch,
  CloudHostStatusEvent,
  DiscoveredRemoteRepo,
  HostDoctorReport,
  HostId,
  PollEventsResult,
  ProjectId,
  RemoteAgentId,
  RequestId,
  RequestReceipt,
  RestorePointId,
  RetryPartialPushRequest,
  RunId,
  RunReport,
  RunSummary,
  RunWorkflowRequest,
  SequencedCloudEvent,
  SyncApplyRequest,
  SyncApplyResult,
  SyncComparison,
  SyncDiffItem,
  SyncDirection,
  SyncOpenWorktreeRequest,
  SyncOpenWorktreeResult,
  SyncPreviewRequest,
  SyncPreviewResult,
  SyncResolveConflictRequest,
  SyncRestorePoint,
  WorkflowDraft,
  WorkflowId,
  WorkflowRecord,
  WorkflowTemplateId,
  WorkflowValidationResult,
  WorkspaceCopy,
  WorkspaceCopyId,
  WorkspaceCreateRequest,
  WorkspaceMappingPatch,
} from "../cloud/types";
import type {
  AuthStatus,
  Automation,
  AutomationProjectTarget,
  AutomationRun,
  AutomationRunOutputChunk,
  AutomationSaveInput,
  Bridge,
  BuiltinSkillId,
  AcpGenerateCommitMessageParams,
  ExtensionsSnapshot,
  ExternalDependencyEntry,
  ExternalDependencyQuery,
  SkillInstallation,
  SkillTargetHost,
  ExternalSubagentUpdate,
  FileMeta,
  GitActionResult,
  GitBlameRange,
  GitDiffBlame,
  GitDiffHunk,
  GitBranchInfo,
  GitBranchComparison,
  GitCommitDetail,
  GitCommitLogPage,
  GitCommitResult,
  GitCreatePlan,
  GitCommitContext,
  GitDiffContextLines,
  GitDiffContextSource,
  GitFileDiff,
  GitMergePlan,
  GitMergePreview,
  GitPushPreview,
  GitPushTarget,
  GitResetMode,
  GitSyncResult,
  GitStashEntry,
  MergeConflict,
  GuardStatus,
  HarnessAuthChangedPayload,
  HarnessCatalogChangedPayload,
  CommitCleanupWarningPayload,
  HarnessChangelog,
  HarnessUpdateCheck,
  HarnessUpdateProgress,
  HarnessUpdateResult,
  HarnessUsage,
  ImagePayload,
  LoadedSession,
  LoadedSubagentSession,
  PermissionDecision,
  PluginInfo,
  ProjectFileImage,
  RegisteredMedia,
  ProviderPreview,
  ProviderProfileInput,
  ProviderResult,
  ProviderState,
  ResolvedExternalDependency,
  RewoundSession,
  RouterCall,
  SessionEventPayload,
  SessionSummary,
  StartSessionArgs,
  SwarmBoard,
  SubagentSummary,
  TerminalGitContext,
  TerminalPathEntry,
  TerminalShellEditingState,
  TreeDiffFiles,
  TreeFileDiff,
  TreeRestoreResult,
  UiMode,
  WorktreeCandidates,
  WorktreeCreateArgs,
  WorktreeCreateResult,
  WorktreeRemoveArgs,
  WorktreeRemoveResult,
  WorktreeRepoStatus,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileWriteResult,
  WorkspaceGitFileStatuses,
  WorkspaceGitSnapshot,
  WorkspaceSymbolMatch,
  WorkspaceTextSearchResult,
  WorkspaceTreeCapture,
} from "./types";

function invoke<T>(command: string, args?: Parameters<typeof invokeNative>[1]): Promise<T> {
  return invokeNative<T>(command, args).catch(error => {
    throw localizeBackendError(error);
  });
}

function nullableMessage(message: string | null): string | null {
  return message === null ? null : localizeBackendMessage(message);
}

function localizeWithError<T extends { error: string | null }>(row: T): T {
  return { ...row, error: nullableMessage(row.error) };
}

function localizeWithWarnings<T extends { warnings: string[] }>(result: T): T {
  return { ...result, warnings: result.warnings.map(warning => localizeBackendMessage(warning)) };
}

function localizeGuardStatus(status: GuardStatus): GuardStatus {
  return { ...status, reason: nullableMessage(status.reason) };
}

function localizeSessionEvent(payload: SessionEventPayload): SessionEventPayload {
  const { event } = payload;
  if (event.kind === "control_error") {
    return { ...payload, event: { ...event, error: localizeBackendMessage(event.error) } };
  }
  if (event.kind === "acp_error") {
    return { ...payload, event: { ...event, message: localizeBackendMessage(event.message) } };
  }
  return payload;
}

export function createTauriBridge(): Bridge {
  return {
    routerWorkspaceDefault: () => invoke("router_workspace_default"),
    routerWorkspaceSetup: (args) => invoke("router_workspace_setup", args),
    routerWorkspaceValidate: (path, protectedPaths, apply) => invoke("router_workspace_validate", {path, protectedPaths, apply}),
    // The Router also returns these errors to its agent as tool results.
    routerMemory: (args) => invokeNative("router_memory", args),
    routerSearchHistory: (query, sessions, recent, fullText, requestId) => invokeNative("router_search_history", {query, sessions, recent, fullText, requestId}),
    cancelSessionHistorySearch: requestId => invokeNative("cancel_session_history_search", { requestId }),
    onRouterCall: (handler) => listen<RouterCall>("router-call", ({payload}) => handler(payload)),
    routerReply: (tabId, requestId, result, isError) => invoke("router_reply", {tabId, requestId, result, isError}),
    async openTerminal(cwd, cols, rows) {
      const id = await invoke<number>("terminal_open", { cwd, cols, rows });
      return {
        pathEntries: (directory, prefix, directoriesOnly) =>
          invoke<TerminalPathEntry[]>("terminal_path_entries", { id, directory, prefix, directoriesOnly }),
        gitContext: () => invoke<TerminalGitContext | null>("terminal_git_context", { id }),
        shellEditingState: () => invoke<TerminalShellEditingState>("terminal_shell_editing_state", { id }),
        read: () => invoke<ArrayBuffer>("terminal_read", { id }),
        write: (data) => invoke<void>("terminal_write", { id, data }),
        resize: (cols, rows) => invoke<void>("terminal_resize", { id, cols, rows }),
        close: () => invoke<void>("terminal_close", { id }),
      };
    },
    pluginManage: (request) => invoke<PluginInfo[]>("plugin_manage", { ...request }).then(rows =>
      rows.map(row => row.mascotError ? { ...row, mascotError: localizeBackendMessage(row.mascotError) } : row)),
    harnessStatus: (harness) => invoke("harness_status", { harness }),
    acpStart: (args) => invoke("acp_start", { ...args }),
    acpPrompt: (tabId, text, images, routerMode) => invoke("acp_prompt", { tabId, text, images, routerMode }),
    acpSteer: (tabId, text, images) => invoke("acp_steer", { tabId, text, images }),
    acpRespondPermission: (tabId, requestId, optionId) => invoke("acp_respond_permission", { tabId, requestId, optionId }),
    acpAnswerForm: (tabId, requestId, response) => invoke("acp_answer_form", { tabId, requestId, response }),
    codexAnswer: (tabId, requestId, answers, followUp) => invoke("codex_answer", { tabId, requestId, answers, followUp }),
    acpSetConfig: (tabId, configId, value) => invoke("acp_set_config", { tabId, configId, value }),
    acpCancel: (tabId) => invoke("acp_cancel", { tabId }),
    acpStopWait: (tabId) => invoke("acp_stop_wait", { tabId }),
    codexHistory: (query) => invoke("codex_history", { ...query }),
    acpListSessions: (harness) => invoke("acp_list_sessions", { harness }),
    codexRevert: (tabId, sessionId, turnId) => invoke("codex_revert", { tabId, sessionId, turnId }),
    acpGenerateCommitMessage: (params: AcpGenerateCommitMessageParams) =>
      invoke<string>("acp_generate_commit_message", {
        harness: params.harness,
        effort: params.effort ?? null,
        requestId: params.requestId,
        tabId: params.tabId ?? null,
        cwd: params.cwd,
        prompt: params.prompt,
        model: params.model ?? null,
      }),
    acpCancelCommitMessage: (requestId: string) =>
      invoke<void>("acp_cancel_commit_message", { requestId }),
    onCommitCleanupWarning: (handler) =>
      listen<CommitCleanupWarningPayload>("commit-cleanup-warning", ({ payload }) =>
        handler({ ...payload, message: localizeBackendMessage(payload.message) }),
      ),
    acpForkSession: (harness, sessionId, cwd, messageId) =>
      invoke("acp_fork_session", { harness, sessionId, cwd, messageId: messageId ?? null }),
    listSlashCommands: (harness, cwd) => invoke("list_slash_commands", { harness, cwd }),
    harnessModels: (harness) => invoke("harness_models", { harness }),
    harnessCatalog: (harness, cwd) => invoke("harness_catalog", { harness, cwd: cwd || null }),
    watchHarnessCatalog: (harness, cwd) => invoke("watch_harness_catalog", { harness, cwd: cwd || null }),
    onHarnessCatalogChanged: (handler) =>
      listen<HarnessCatalogChangedPayload>("harness-catalog-changed", ({ payload }) => handler(payload)),
    async harnessUsage(harness, force) {
      const result = await invoke<HarnessUsage>("harness_usage", { harness, force: force ?? false });
      if (harness !== "claude") return result;
      return { groups: result.groups.map(group => ({
        ...group,
        name: localizeBackendMessage(group.name),
        buckets: group.buckets.map(bucket => ({ ...bucket, name: localizeBackendMessage(bucket.name) })),
      })) };
    },
    checkHarnessAuth: (harness, verify) =>
      invoke<boolean>("check_harness_auth", { harness, verify: verify ?? false }),
    onHarnessAuthChanged: (handler) =>
      listen<HarnessAuthChangedPayload>("harness-auth-changed", ({ payload }) => handler(payload)),
    usageHistory: () => invoke("usage_history"),
    usagePricingCatalog: (force) => invoke("usage_pricing_catalog", { force: force ?? false }),
    pluginUsageHistory: (id) => invoke("plugin_usage_history", { id }),
    checkAppUpdate: () => invoke("check_app_update"),
    installAppUpdate: (version, onProgress) => {
      const progress = new Channel<number>();
      progress.onmessage = onProgress;
      return invoke("install_app_update", { version, progress });
    },
    restartAfterUpdate: () => invoke("restart_after_update"),
    harnessCheckUpdates: (harnesses) =>
      invoke<HarnessUpdateCheck[]>("harness_check_updates", { harnesses: harnesses ?? null })
        .then(rows => rows.map(localizeWithError)),
    harnessRunUpdate: (harness, options) =>
      invoke<HarnessUpdateResult>("harness_run_update", {
        harness,
        targetVersion: options?.targetVersion ?? null,
        bypassGuard: options?.bypassGuard ?? false,
        noTimeout: options?.noTimeout ?? false,
      }).then(result => ({ ...result, message: nullableMessage(result.message) })),
    onHarnessUpdateProgress: (handler) =>
      listen<HarnessUpdateProgress>("harness-update-progress", ({ payload }) =>
        handler({ ...payload, detail: localizeBackendMessage(payload.detail) })),
    harnessChangelog: (harness, targetVersion) =>
      invoke<HarnessChangelog>("harness_changelog", { harness, targetVersion: targetVersion ?? null }).then(localizeWithError),
    acpDeleteSessions: (harness, sessionIds) => invoke("acp_delete_sessions", { harness, sessionIds }),
    listSubagents: (harness, sessionId, cwd, tabId) =>
      invoke<SubagentSummary[]>("list_subagents", { harness, sessionId, cwd, tabId: tabId ?? null }).then(
        (items) =>
          items.map((item) =>
            item.latestActivity
              ? { ...item, latestActivity: localizeBackendMessage(item.latestActivity) }
              : item,
          ),
      ),
    loadSubagentSession: (harness, parentSessionId, subagentSessionId, cwd, tabId, ifNoneMatch) =>
      invoke<LoadedSubagentSession>("load_subagent_session", {
        harness,
        parentSessionId,
        subagentSessionId,
        cwd,
        tabId: tabId ?? null,
        ifNoneMatch: ifNoneMatch ?? null,
      }),
    getSwarmBoard: (sessionId) => invoke<SwarmBoard | null>("get_swarm_board", { sessionId }),
    initClaudeMode: (existingInstall) => invoke("init_claude_mode", { existingInstall }),
    waitForScheduleMinute: () => invoke("wait_for_schedule_minute"),
    setClaudeGuardEnabled: (enabled) => invoke("set_claude_guard_enabled", { enabled }),
    localClaudeBin: () => invoke("local_claude_bin"),
    guardStatus: () => invoke<GuardStatus>("guard_status").then(localizeGuardStatus),
    openGuardApp: () => invoke("open_guard_app"),
    claudeLoginTerminal: (cwd) => invoke("claude_login_terminal", { cwd }),
    cliAuthStatus: (cwd) => invoke<AuthStatus>("cli_auth_status", { cwd }),
    cliVersion: (cwd) => invoke<string | null>("cli_version", { cwd }),
    startSession: (args: StartSessionArgs) =>
      invoke("start_session", {
        tabId: args.tabId,
        router: args.router,
        cwd: args.cwd,
        model: args.model,
        effort: args.effort,
        mode: args.mode,
        resumeSessionId: args.resumeSessionId,
        forkSession: args.forkSession ?? false,
        noSessionPersistence: args.noSessionPersistence ?? false,
        disableTools: args.disableTools ?? false,
        allowQuestions: args.allowQuestions ?? false,
        forwardSubagentText: args.forwardSubagentText ?? false,
        promptSuggestions: args.promptSuggestions ?? false,
        disableSlashCommands: args.disableSlashCommands ?? false,
        strictMcpConfig: args.strictMcpConfig ?? false,
        sessionName: args.sessionName ?? null,
        pinEffort: args.pinEffort ?? false,
        fastMode: args.fastMode ?? null,
      }),
    sendUserMessage: (tabId, text, images: ImagePayload[], routerMode) =>
      invoke("send_user_message", { tabId, text, images, routerMode }),
    respondPermission: (tabId, requestId, decision: PermissionDecision, rememberTool) =>
      invoke("respond_permission", { tabId, requestId, decision, rememberTool }),
    setPermissionMode: (tabId, mode: UiMode) => invoke("set_permission_mode", { tabId, mode }),
    setModel: (tabId, model) => invoke("set_model", { tabId, model }),
    setFastMode: (tabId, enabled) => invoke<boolean>("set_fast_mode", { tabId, enabled }),
    readTaskOutput: (path, taskId) => invoke("read_task_output", { path, taskId }),
    shellTask: (tabId,taskId,stop)=>invoke("shell_task",{tabId,taskId,stop}),
    interrupt: (tabId) => invoke<string>("interrupt", { tabId }),
    stopSession: (tabId) => invoke("stop_session", { tabId }),
    listSessions: () => invoke<SessionSummary[]>("list_sessions"),
    loadSession: (path) => invoke<LoadedSession>("load_session", { path }),
    resolveSessionPath: (harness, sessionId, hintPath) =>
      invoke<string | null>("resolve_session_path", {
        harness,
        sessionId,
        hintPath: hintPath ?? null,
      }),
    forkSession: (sessionId, targetUuid) => invoke<LoadedSession>("fork_session", { sessionId, targetUuid }),
    rewindSession: (sessionId, targetUuid, userTurnIndex, userTurnsFromEnd) =>
      invoke<RewoundSession>("rewind_session", {
        sessionId,
        targetUuid,
        userTurnIndex,
        userTurnsFromEnd: userTurnsFromEnd ?? null,
      }),
    renameSession: (sessionId, title) => invoke("rename_session", { sessionId, title }),
    deleteSession: (sessionId) => invoke<boolean>("delete_session", { sessionId }),
    antigravitySkill: (harness, action) => invoke<SkillInstallation>(`antigravity_skill_${action}`, { harness }),
    builtinSkill: (skill: BuiltinSkillId, host: SkillTargetHost, action) =>
      invoke<SkillInstallation>(`builtin_skill_${action}`, { skill, host }),
    automationsList: (projectPaths) =>
      invoke<Automation[]>("automations_list", { projectPaths }).then((rows) =>
        rows.map((item) => (item.error ? { ...item, error: localizeBackendMessage(item.error) } : item)),
      ),
    automationsProjectTargets: (cwd) =>
      invoke<AutomationProjectTarget[]>("automations_project_targets", { cwd }),
    automationSave: (input: AutomationSaveInput, projectPaths) =>
      invoke<Automation>("automation_save", { input, projectPaths: projectPaths ?? null }).then((item) =>
        item.error ? { ...item, error: localizeBackendMessage(item.error) } : item,
      ),
    automationDelete: (id, projectPaths) =>
      invoke<void>("automation_delete", { id, projectPaths: projectPaths ?? null }),
    automationTrust: (id, projectPaths) =>
      invoke<Automation>("automation_trust", { id, projectPaths: projectPaths ?? null }),
    automationRun: (id, params, projectPaths) =>
      invoke<AutomationRun>("automation_run", { id, params, projectPaths: projectPaths ?? null }),
    automationStop: (runId) => invoke<void>("automation_stop", { runId }),
    automationRuns: (id) => invoke<AutomationRun[]>("automation_runs", { id }),
    automationRunOutput: (runId, offset) =>
      invoke<AutomationRunOutputChunk>("automation_run_output", { runId, offset }),
    revealPath: (path) => invoke<void>("reveal_path", { path }),
    onAutomationsChanged: (handler) => listen("automations-changed", () => handler()),
    onAutomationRunUpdated: (handler) =>
      listen<AutomationRun>("automation-run-updated", ({ payload }) => handler(payload)),
    antigravitySubagentHistory: (harness, sessionId) =>
      invoke<ExternalSubagentUpdate[]>("antigravity_subagent_history", { harness, sessionId }),
    listExtensions: (cwd) => invoke<ExtensionsSnapshot>("list_extensions", { cwd }),
    inspectFile: (path) => invoke<FileMeta>("inspect_file", { path }),
    listProjectFiles: (cwd, query) => invoke<string[]>("list_project_files", { cwd, query }),
    readImageFile: (path) => invoke<ProjectFileImage>("read_image_file", { path }),
    registerMediaFile: (path) => invoke<RegisteredMedia>("register_media_file", { path }),
    openMediaFile: (path) => invoke<void>("open_media_file", { path }),
    copyImageToClipboard: (input) =>
      invoke<void>("copy_image_to_clipboard", {
        path: input.path ?? null,
        data: input.data ?? null,
        mediaType: input.mediaType ?? null,
      }),
    listWorkspaceDir: (cwd, relDir, showHidden) =>
      invoke<WorkspaceFileEntry[]>("list_workspace_dir", { cwd, relDir, showHidden }),
    cancelFileSearch: (requestId) => invoke<void>("cancel_file_search", { requestId }),
    searchWorkspaceFiles: (cwd, query, showHidden, exactType, options) =>
      invoke<WorkspaceFileEntry[]>("search_workspace_files", { cwd, query, showHidden, exactType, ...options }),
    searchWorkspaceText: (cwd, query, opts) =>
      invoke<WorkspaceTextSearchResult>("search_workspace_text", {
        requestId: opts?.requestId,
        cwd,
        query,
        caseSensitive: opts?.caseSensitive ?? false,
        wholeWord: opts?.wholeWord ?? false,
        showHidden: opts?.showHidden ?? false,
      }),
    searchExternalDependencies: (cwd, query, requestId) =>
      invoke<ExternalDependencyEntry[]>("search_external_dependencies", { cwd, query, requestId }),
    searchWorkspaceSymbol: (cwd, symbol, mode, opts) =>
      invoke<WorkspaceSymbolMatch[]>("search_workspace_symbol", {
        cwd,
        symbol,
        mode,
        exts: opts?.exts ? [...opts.exts] : null,
        sourcePath: opts?.sourcePath ?? null,
        sourceLine: opts?.sourceLine ?? null,
        ownerType: opts?.ownerType ?? null,
        ownerPackage: opts?.ownerPackage ?? null,
        arity: opts?.arity ?? null,
        receiverExpr: opts?.receiverExpr ?? null,
        callKind: opts?.callKind ?? null,
      }),
    readWorkspaceFile: (cwd, relPath) =>
      invoke<WorkspaceFileContent>("read_workspace_file", { cwd, relPath }),
    writeWorkspaceFile: (cwd, relPath, content, expectedStamp) =>
      invoke<WorkspaceFileWriteResult>("write_workspace_file", {
        cwd,
        relPath,
        content,
        expectedStamp: expectedStamp ?? null,
      }),
    workspaceFileStamps: (cwd, relPaths) =>
      invoke<(string | null)[]>("workspace_file_stamps", { cwd, relPaths }),
    resolveExternalDependency: (cwd, query: ExternalDependencyQuery) =>
      invoke<ResolvedExternalDependency | null>("resolve_external_dependency", { cwd, query }),
    revealInFinder: (cwd, relPath) =>
      invoke<void>("reveal_in_finder", { cwd, relPath }),
    openExternal: (url) => invoke("open_external", { url }),
    pickDirectory: async () => {
      const picked = await open({ directory: true, multiple: false });
      return typeof picked === "string" ? picked : null;
    },
    pickFiles: async () => {
      const picked = await open({ multiple: true, directory: false });
      if (Array.isArray(picked)) return picked;
      return typeof picked === "string" ? [picked] : [];
    },
    async translationCapabilities() {
      const capabilities = await invoke<Awaited<ReturnType<Bridge["translationCapabilities"]>>>("translation_capabilities");
      return capabilities.appleReason
        ? { ...capabilities, appleReason: localizeBackendMessage(capabilities.appleReason) }
        : capabilities;
    },
    // The compact translation error indicator uses the original wording.
    translateThinking: (request) => invokeNative("translate_thinking", { request }),
    cancelTranslation: (requestId) => invoke("cancel_translation", { requestId }),
    providerState: () => invoke<ProviderState>("provider_state"),
    providerSaveProfile: (input: ProviderProfileInput) => invoke<ProviderState>("provider_save_profile", { input }),
    providerDeleteProfile: (id: string) => invoke<ProviderState>("provider_delete_profile", { id }),
    providerPreview: (profileId: string | null) => invoke<ProviderPreview>("provider_preview", { profileId }).then(result => ({
      ...localizeWithWarnings(result),
      changes: result.changes.map(change => ({ ...change, path: localizeBackendMessage(change.path) })),
    })),
    providerApply: (profileId: string) => invoke<ProviderResult>("provider_apply", { profileId }).then(localizeWithWarnings),
    providerRestore: () => invoke<ProviderResult>("provider_restore").then(localizeWithWarnings),
    gitWorkspaceSnapshot: (cwd: string, maxDepth?: number) =>
      invoke<WorkspaceGitSnapshot>("git_workspace_snapshot", { cwd, maxDepth: maxDepth ?? null })
        .then(snapshot => ({ ...snapshot, repos: snapshot.repos.map(localizeWithError) })),
    gitWorkspaceFileStatuses: (cwd: string, maxDepth?: number) =>
      invoke<WorkspaceGitFileStatuses>("git_workspace_file_statuses", { cwd, maxDepth: maxDepth ?? null }),
    gitCommitContext: (cwd, repoRelPath) => invoke<GitCommitContext>("git_commit_context", { cwd, repoRelPath }),
    gitFileDiff: (cwd: string, repoRelPath: string, filePath: string, staged: boolean, untracked: boolean, commitContext = false) =>
      invoke<GitFileDiff>("git_file_diff", { cwd, repoRelPath, filePath, staged, untracked, commitContext }),
    gitFileBlame: (cwd: string, relPath: string) =>
      invoke<GitBlameRange[]>("git_file_blame", { cwd, relPath }),
    gitDiffBlame: (cwd: string, repoRelPath: string, filePath: string, source: GitDiffContextSource | null, expectedOldBlobOid: string | null, hunks: GitDiffHunk[]) =>
      invoke<GitDiffBlame>("git_diff_blame", { cwd, repoRelPath, filePath, source, expectedOldBlobOid, hunks }),
    gitDiffContextLines: (
      cwd: string,
      repoRelPath: string,
      filePath: string,
      source: GitDiffContextSource,
      startLine: number,
      endLine: number,
      expectedOldBlobOid?: string | null,
    ) =>
      invoke<GitDiffContextLines>("git_diff_context_lines", {
        cwd,
        repoRelPath,
        filePath,
        source,
        startLine,
        endLine,
        expectedOldBlobOid: expectedOldBlobOid ?? null,
      }),
    gitFileAction: (
      cwd: string,
      repoRelPath: string,
      action: "stage" | "unstage" | "discard" | "delete" | "stageAll" | "unstageAll",
      filePath?: string,
      untracked?: boolean,
      expectedWorktreeHash?: string | null,
    ) =>
      invoke<GitActionResult>("git_file_action", {
        cwd,
        repoRelPath,
        action,
        filePath: filePath ?? null,
        untracked: untracked ?? null,
        expectedWorktreeHash: expectedWorktreeHash ?? null,
      }).then(result => ({ ...result, message: localizeBackendMessage(result.message) })),
    gitCommit: (
      cwd: string,
      repoRelPath: string,
      message: string,
      stageAllIfEmpty?: boolean,
      files?: string[],
      expectedBranch?: string,
    ) =>
      invoke<GitCommitResult>("git_commit", {
        cwd,
        repoRelPath,
        message,
        stageAllIfEmpty: stageAllIfEmpty ?? false,
        files: files ?? null,
        expectedBranch: expectedBranch ?? null,
      }).then(result => ({ ...result, message: localizeBackendMessage(result.message) })),
    gitIndexStamps: (cwd, repos) => invoke<string[]>("git_index_stamps", { cwd, repos }),
    gitStashList: (cwd, repoRelPath) =>
      invoke<GitStashEntry[]>("git_stash_list", { cwd, repoRelPath }),
    gitStash: (cwd, repoRelPath, request) =>
      invoke<GitActionResult>("git_stash", { cwd, repoRelPath, request })
        .then(result => ({ ...result, message: localizeBackendMessage(result.message) })),
    gitMerge: (cwd, repoRelPath, request) =>
      invoke<MergeConflict | null>("git_merge", { cwd, repoRelPath, request }),
    gitSync: (cwd: string, repoRelPath: string, action: "fetch" | "pull" | "push") =>
      invoke<GitSyncResult>("git_sync", { cwd, repoRelPath, action })
        .then(result => ({ ...result, output: localizeBackendMessage(result.output) })),
    gitBranches: (cwd: string, repoRelPath: string) =>
      invoke<GitBranchInfo>("git_branches", { cwd, repoRelPath }),
    gitPrepareBranch: (cwd: string, repoRelPath: string, plan: GitCreatePlan) =>
      invoke<string>("git_prepare_branch", { cwd, repoRelPath, plan }),
    gitCreateBranch: (cwd: string, repoRelPath: string, plan: GitCreatePlan, oid: string) =>
      invoke<void>("git_create_branch", { cwd, repoRelPath, plan, oid }),
    gitSwitchBranch: (cwd: string, repoRelPath: string, refName: string) =>
      invoke<void>("git_switch_branch", { cwd, repoRelPath, refName }),
    gitMergePreview: (cwd: string, repoRelPath: string, branch: string, source: string) =>
      invoke<GitMergePreview>("git_merge_preview", { cwd, repoRelPath, branch, source }),
    gitMergeBranch: (cwd: string, repoRelPath: string, plan: GitMergePlan) =>
      invoke<GitSyncResult>("git_merge_branch", { cwd, repoRelPath, plan })
        .then(result => ({ ...result, output: localizeBackendMessage(result.output) })),
    gitPushPreview: (cwd: string, repoRelPath: string, target: GitPushTarget) =>
      invoke<GitPushPreview>("git_push_preview", { cwd, repoRelPath, target }),
    gitPushTarget: (cwd: string, repoRelPath: string, target: GitPushTarget, expectedHead: string) =>
      invoke<GitSyncResult>("git_push_target", { cwd, repoRelPath, target, expectedHead })
        .then(result => ({ ...result, output: localizeBackendMessage(result.output) })),
    gitCommitLog: (cwd, repoRelPath, limit, skip, targetRef, options) =>
      invoke<GitCommitLogPage>("git_commit_log", {
        cwd,
        repoRelPath,
        targetRef: targetRef ?? null,
        limit: limit ?? null,
        skip: skip ?? null,
        excludeRefs: options?.excludeRefs?.length ? [...options.excludeRefs] : null,
        firstParent: options?.firstParent ?? false,
      }),
    gitCompareBranch: (cwd, repoRelPath, baseRef, targetRef) =>
      invoke<GitBranchComparison>("git_compare_branch", { cwd, repoRelPath, baseRef, targetRef }),
    gitCommitDetail: (cwd: string, repoRelPath: string, hash: string) =>
      invoke<GitCommitDetail>("git_commit_detail", { cwd, repoRelPath, hash }),
    gitResetCommit: (
      cwd: string,
      repoRelPath: string,
      targetHash: string,
      mode: GitResetMode,
      expectedHead: string,
      expectedBranch?: string | null,
    ) =>
      invoke<GitActionResult>("git_reset_commit", {
        cwd,
        repoRelPath,
        targetHash,
        mode,
        expectedHead,
        expectedBranch: expectedBranch ?? null,
      }).then(result => ({ ...result, message: localizeBackendMessage(result.message) })),
    gitRevertCommit: (
      cwd: string,
      repoRelPath: string,
      targetHash: string,
      expectedHead: string,
      expectedBranch?: string | null,
    ) =>
      invoke<GitCommitResult>("git_revert_commit", {
        cwd,
        repoRelPath,
        targetHash,
        expectedHead,
        expectedBranch: expectedBranch ?? null,
      }).then(result => ({ ...result, message: localizeBackendMessage(result.message) })),
    gitChangedCount: (cwd: string) => invoke<number>("git_changed_count", { cwd }),
    reviewCaptureTrees: (cwd: string) => invoke<WorkspaceTreeCapture>("review_capture_trees", { cwd })
      .then(snapshot => ({ ...snapshot, repos: snapshot.repos.map(localizeWithError) })),
    reviewTreeDiffFiles: (cwd: string, repoRelPath: string, baseTree: string, targetTree: string | null) =>
      invoke<TreeDiffFiles>("review_tree_diff_files", { cwd, repoRelPath, baseTree, targetTree }),
    reviewTreeFileDiff: (
      cwd: string,
      repoRelPath: string,
      baseTree: string,
      targetTree: string | null,
      filePath: string,
      oldPath?: string | null,
    ) =>
      invoke<TreeFileDiff>("review_tree_file_diff", {
        cwd,
        repoRelPath,
        baseTree,
        targetTree,
        filePath,
        oldPath: oldPath ?? null,
      }),
    reviewRestoreTree: (
      cwd: string,
      repoRelPath: string,
      targetTree: string,
      files?: string[] | null,
      excludedPaths?: string[] | null,
    ) =>
      invoke<TreeRestoreResult>("review_restore_tree", {
        cwd,
        repoRelPath,
        targetTree,
        files: files ?? null,
        excludedPaths: excludedPaths ?? null,
      }).then(result => ({
        ...result,
        message: localizeBackendMessage(result.message),
        skipped: result.skipped.map(item => ({ ...item, reason: localizeBackendMessage(item.reason) })),
      })),
    worktreeCandidates: (cwd: string) => invoke<WorktreeCandidates>("worktree_candidates", { cwd })
      .then(result => ({ ...result, repos: result.repos.map(localizeWithError) })),
    worktreeCreate: (args: WorktreeCreateArgs) => invoke<WorktreeCreateResult>("worktree_create", { args }).then(localizeWithWarnings),
    worktreeStatus: (cwd: string, name: string, branch: string, repos: string[]) =>
      invoke<WorktreeRepoStatus[]>("worktree_status", { cwd, name, branch, repos }).then(rows => rows.map(localizeWithError)),
    worktreeRemove: (args: WorktreeRemoveArgs) => invoke<WorktreeRemoveResult>("worktree_remove", { args }).then(localizeWithWarnings),
    onSessionEvent: (handler) =>
      listen<SessionEventPayload>("session-event", ({ payload }) => handler(localizeSessionEvent(payload))),
    onGuardStatus: (handler) => listen<GuardStatus>("guard-status", ({ payload }) => handler(localizeGuardStatus(payload))),
    onFileDrop: (handler) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "drop") handler(event.payload.paths, event.payload.position);
      }),
    onFileDragState: (handler) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          handler(true, event.payload.position);
        } else if (event.payload.type === "leave" || event.payload.type === "drop") {
          handler(false);
        }
      }),
    setWindowMaterial: (glass, dark, onFullscreen) => {
      const fullscreen = new Channel<boolean>();
      fullscreen.onmessage = onFullscreen;
      return invoke<boolean>("set_window_material", { glass, dark, fullscreen });
    },
    setSleepPrevention: (runningTasks, scheduledMessages) =>
      invoke<void>("set_sleep_prevention", { runningTasks, scheduledMessages }),

    // --- Cloud Hosts, Remote Agents, Workspaces, Sync, Workflows, Runs & Approvals ---
    cloudListHosts: () =>
      invoke<CloudHost[]>("cloud_list_hosts").then((rows) =>
        rows.map((h) => ({ ...h, lastError: nullableMessage(h.lastError ?? null) })),
      ),
    cloudAddHost: (input: CloudHostInput) => invoke<CloudHost>("cloud_add_host", { input }),
    cloudUpdateHost: (patch: CloudHostPatch) => invoke<CloudHost>("cloud_update_host", { patch }),
    cloudRemoveHost: (hostId: HostId) => invoke<void>("cloud_remove_host", { hostId }),
    cloudConnectHost: (hostId: HostId) => invoke<CloudHost>("cloud_connect_host", { hostId }),
    cloudDisconnectHost: (hostId: HostId) => invoke<CloudHost>("cloud_disconnect_host", { hostId }),
    cloudDoctorHost: (hostId: HostId) => invoke<HostDoctorReport>("cloud_doctor_host", { hostId }),

    cloudAgentConfigStatus: (hostId: HostId, scope?: AgentConfigScope, projectId?: ProjectId | null) =>
      invoke<AgentConfigStatus[]>("cloud_agent_config_status", {
        hostId,
        scope: scope ?? "host",
        projectId: projectId ?? null,
      }),
    cloudAgentConfigPreview: (request: AgentConfigApplyRequest) =>
      invoke<AgentConfigPreview>("cloud_agent_config_preview", { request }).then(localizeWithWarnings),
    cloudAgentConfigApply: (request: AgentConfigApplyRequest) =>
      invoke<AgentConfigStatus>("cloud_agent_config_apply", { request }),
    cloudAgentRedetect: (hostId: HostId) =>
      invoke<AgentConfigStatus[]>("cloud_agent_redetect", { hostId }),
    cloudAgentLoginStart: (hostId: HostId, agent: RemoteAgentId) =>
      invoke<AgentLoginStartResult>("cloud_agent_login_start", { hostId, agent }).then((res) => ({
        ...res,
        message: localizeBackendMessage(res.message),
      })),

    cloudListWorkspaces: (hostId?: HostId | null) =>
      invoke<WorkspaceCopy[]>("cloud_list_workspaces", { hostId: hostId ?? null }),
    cloudGetWorkspace: (workspaceCopyId: WorkspaceCopyId) =>
      invoke<WorkspaceCopy | null>("cloud_get_workspace", { workspaceCopyId }),
    cloudCreateWorkspace: (request: WorkspaceCreateRequest) =>
      invoke<{ workspace: WorkspaceCopy; receipt: RequestReceipt }>("cloud_create_workspace", { request }),
    cloudUpdateWorkspaceMappings: (patch: WorkspaceMappingPatch) =>
      invoke<WorkspaceCopy>("cloud_update_workspace_mappings", { patch }),
    cloudDeleteWorkspace: (workspaceCopyId: WorkspaceCopyId, force?: boolean) =>
      invoke<void>("cloud_delete_workspace", { workspaceCopyId, force: force ?? false }),
    cloudDiscoverRemoteRepos: (hostId: HostId, remotePath: string, maxDepth?: number) =>
      invoke<DiscoveredRemoteRepo[]>("cloud_discover_remote_repos", {
        hostId,
        remotePath,
        maxDepth: maxDepth ?? 2,
      }),

    cloudSyncCompare: (workspaceCopyId: WorkspaceCopyId, direction: SyncDirection) =>
      invoke<SyncComparison>("cloud_sync_compare", { workspaceCopyId, direction }).then(localizeWithWarnings),
    cloudSyncPreview: (request: SyncPreviewRequest) =>
      invoke<SyncPreviewResult>("cloud_sync_preview", { request }).then(localizeWithWarnings),
    cloudSyncApply: (request: SyncApplyRequest) =>
      invoke<SyncApplyResult>("cloud_sync_apply", { request }).then(localizeWithWarnings),
    cloudSyncResolveConflict: (request: SyncResolveConflictRequest) =>
      invoke<SyncDiffItem>("cloud_sync_resolve_conflict", { request }),
    cloudSyncListRestorePoints: (workspaceCopyId: WorkspaceCopyId) =>
      invoke<SyncRestorePoint[]>("cloud_sync_list_restore_points", { workspaceCopyId }),
    cloudSyncRestorePoint: (requestId: RequestId, workspaceCopyId: WorkspaceCopyId, restorePointId: RestorePointId) =>
      invoke<SyncApplyResult>("cloud_sync_restore_point", { requestId, workspaceCopyId, restorePointId }).then(
        localizeWithWarnings,
      ),
    cloudSyncOpenInLocalWorktree: (request: SyncOpenWorktreeRequest) =>
      invoke<SyncOpenWorktreeResult>("cloud_sync_open_in_local_worktree", { request }).then(localizeWithWarnings),

    cloudListWorkflows: (hostId?: HostId | null) =>
      invoke<WorkflowRecord[]>("cloud_list_workflows", { hostId: hostId ?? null }),
    cloudGetWorkflow: (workflowId: WorkflowId) =>
      invoke<WorkflowRecord | null>("cloud_get_workflow", { workflowId }),
    cloudCreateWorkflowFromTemplate: (args: {
      templateId: WorkflowTemplateId;
      hostId: HostId;
      projectId?: ProjectId | null;
      workspaceCopyId?: WorkspaceCopyId | null;
      noGitMode?: boolean;
      name?: string;
    }) =>
      invoke<WorkflowRecord>("cloud_create_workflow_from_template", {
        templateId: args.templateId,
        hostId: args.hostId,
        projectId: args.projectId ?? null,
        workspaceCopyId: args.workspaceCopyId ?? null,
        noGitMode: args.noGitMode ?? false,
        name: args.name ?? null,
      }),
    cloudSaveWorkflowDraft: (draft: WorkflowDraft) =>
      invoke<WorkflowRecord>("cloud_save_workflow_draft", { draft }),
    cloudValidateWorkflow: (draft: WorkflowDraft) =>
      invoke<WorkflowValidationResult>("cloud_validate_workflow", { draft }),
    cloudPublishWorkflow: (workflowId: WorkflowId, draftRevision: number) =>
      invoke<WorkflowRecord>("cloud_publish_workflow", { workflowId, draftRevision }),
    cloudToggleWorkflowEnabled: (workflowId: WorkflowId, enabled: boolean) =>
      invoke<WorkflowRecord>("cloud_toggle_workflow_enabled", { workflowId, enabled }),
    cloudDeleteWorkflow: (workflowId: WorkflowId) =>
      invoke<void>("cloud_delete_workflow", { workflowId }),

    cloudRunWorkflow: (request: RunWorkflowRequest) =>
      invoke<{ run: RunSummary; receipt: RequestReceipt }>("cloud_run_workflow", { request }),
    cloudCancelRun: (requestId: RequestId, runId: RunId) =>
      invoke<RequestReceipt>("cloud_cancel_run", { requestId, runId }),
    cloudListRuns: (filter?: { hostId?: HostId | null; workflowId?: WorkflowId | null }) =>
      invoke<RunSummary[]>("cloud_list_runs", {
        hostId: filter?.hostId ?? null,
        workflowId: filter?.workflowId ?? null,
      }),
    cloudGetRunReport: (runId: RunId) =>
      invoke<RunReport | null>("cloud_get_run_report", { runId }),
    cloudRetryPartialPush: (request: RetryPartialPushRequest) =>
      invoke<{ report: RunReport; receipt: RequestReceipt }>("cloud_retry_partial_push", { request }),
    cloudReconcileRequest: (hostId: HostId, requestId: RequestId) =>
      invoke<RequestReceipt>("cloud_reconcile_request", { hostId, requestId }),

    cloudListApprovals: (filter?: { hostId?: HostId | null; status?: ApprovalStatus | null }) =>
      invoke<ApprovalRequest[]>("cloud_list_approvals", {
        hostId: filter?.hostId ?? null,
        status: filter?.status ?? null,
      }),
    cloudRespondApproval: (request: ApprovalResponseRequest) =>
      invoke<ApprovalResponseResult>("cloud_respond_approval", { request }),
    cloudPollEvents: (hostId: HostId, sinceSeq: number, limit?: number) =>
      invoke<PollEventsResult>("cloud_poll_events", { hostId, sinceSeq, limit: limit ?? 100 }),

    onCloudHostStatus: (handler) =>
      listen<CloudHostStatusEvent>("cloud-host-status", ({ payload }) =>
        handler({ ...payload, lastError: nullableMessage(payload.lastError ?? null) }),
      ),
    onCloudEvent: (handler) =>
      listen<SequencedCloudEvent>("cloud-event", ({ payload }) => handler(payload)),
  };
}
