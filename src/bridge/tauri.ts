import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AuthStatus,
  Bridge,
  ExtensionsSnapshot,
  SkillInstallation,
  ExternalSubagentUpdate,
  FileMeta,
  GitActionResult,
  GitBranchInfo,
  GitCommitResult,
  GitCreatePlan,
  GitCommitContext,
  GitFileDiff,
  GitMergePlan,
  GitMergePreview,
  GitPushPreview,
  GitPushTarget,
  GitSyncResult,
  MergeConflict,
  GuardStatus,
  HarnessChangelog,
  HarnessUpdateCheck,
  HarnessUpdateResult,
  ImagePayload,
  LoadedSession,
  LoadedSubagentSession,
  PermissionDecision,
  ProjectFileImage,
  ProviderPreview,
  ProviderProfileInput,
  ProviderResult,
  ProviderState,
  RewoundSession,
  RouterCall,
  SessionEventPayload,
  SessionSummary,
  StartSessionArgs,
  SwarmBoard,
  SubagentSummary,
  TerminalGitContext,
  TerminalPathEntry,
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
  WorkspaceGitSnapshot,
  WorkspaceSymbolMatch,
  WorkspaceTreeCapture,
} from "./types";

export function createTauriBridge(): Bridge {
  return {
    routerWorkspaceDefault: () => invoke("router_workspace_default"),
    routerWorkspaceSetup: (args) => invoke("router_workspace_setup", args),
    routerWorkspaceValidate: (path, protectedPaths) => invoke("router_workspace_validate", {path, protectedPaths}),
    routerMemory: (args) => invoke("router_memory", args),
    routerSearchHistory: (query, sessions, recent) => invoke("router_search_history", {query, sessions, recent}),
    onRouterCall: (handler) => listen<RouterCall>("router-call", ({payload}) => handler(payload)),
    routerReply: (tabId, requestId, result, isError) => invoke("router_reply", {tabId, requestId, result, isError}),
    async openTerminal(cwd, cols, rows) {
      const id = await invoke<number>("terminal_open", { cwd, cols, rows });
      return {
        pathEntries: (directory, prefix, directoriesOnly) =>
          invoke<TerminalPathEntry[]>("terminal_path_entries", { id, directory, prefix, directoriesOnly }),
        gitContext: () => invoke<TerminalGitContext | null>("terminal_git_context", { id }),
        read: () => invoke<ArrayBuffer>("terminal_read", { id }),
        write: (data) => invoke<void>("terminal_write", { id, data }),
        resize: (cols, rows) => invoke<void>("terminal_resize", { id, cols, rows }),
        close: () => invoke<void>("terminal_close", { id }),
      };
    },
    pluginManage: (request) => invoke("plugin_manage", { ...request }),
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
    acpForkSession: (harness, sessionId, cwd, messageId) =>
      invoke("acp_fork_session", { harness, sessionId, cwd, messageId: messageId ?? null }),
    listSlashCommands: (harness, cwd) => invoke("list_slash_commands", { harness, cwd }),
    harnessModels: (harness) => invoke("harness_models", { harness }),
    harnessUsage: (harness) => invoke("harness_usage", { harness }),
    usageHistory: () => invoke("usage_history"),
    usagePricingCatalog: (force) => invoke("usage_pricing_catalog", { force: force ?? false }),
    pluginUsageHistory: (id) => invoke("plugin_usage_history", { id }),
    harnessCheckUpdates: (harnesses) =>
      invoke<HarnessUpdateCheck[]>("harness_check_updates", { harnesses: harnesses ?? null }),
    harnessRunUpdate: (harness, options) =>
      invoke<HarnessUpdateResult>("harness_run_update", {
        harness,
        targetVersion: options?.targetVersion ?? null,
        bypassGuard: options?.bypassGuard ?? false,
        noTimeout: options?.noTimeout ?? false,
      }),
    onHarnessUpdateProgress: (handler) =>
      listen("harness-update-progress", ({ payload }) => handler(payload as import("./types").HarnessUpdateProgress)),
    harnessChangelog: (harness, targetVersion) =>
      invoke<HarnessChangelog>("harness_changelog", { harness, targetVersion: targetVersion ?? null }),
    acpDeleteSessions: (harness, sessionIds) => invoke("acp_delete_sessions", { harness, sessionIds }),
    listSubagents: (harness, sessionId, cwd, tabId) =>
      invoke<SubagentSummary[]>("list_subagents", { harness, sessionId, cwd, tabId: tabId ?? null }),
    loadSubagentSession: (harness, parentSessionId, subagentSessionId, cwd, tabId) =>
      invoke<LoadedSubagentSession>("load_subagent_session", {
        harness,
        parentSessionId,
        subagentSessionId,
        cwd,
        tabId: tabId ?? null,
      }),
    getSwarmBoard: (sessionId) => invoke<SwarmBoard | null>("get_swarm_board", { sessionId }),
    initClaudeMode: (existingInstall) => invoke("init_claude_mode", { existingInstall }),
    setClaudeGuardEnabled: (enabled) => invoke("set_claude_guard_enabled", { enabled }),
    localClaudeBin: () => invoke("local_claude_bin"),
    guardStatus: () => invoke<GuardStatus>("guard_status"),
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
      }),
    sendUserMessage: (tabId, text, images: ImagePayload[], routerMode) =>
      invoke("send_user_message", { tabId, text, images, routerMode }),
    respondPermission: (tabId, requestId, decision: PermissionDecision, rememberTool) =>
      invoke("respond_permission", { tabId, requestId, decision, rememberTool }),
    setPermissionMode: (tabId, mode: UiMode) => invoke("set_permission_mode", { tabId, mode }),
    setModel: (tabId, model) => invoke("set_model", { tabId, model }),
    readTaskOutput: (path, taskId) => invoke("read_task_output", { path, taskId }),
    shellTask: (tabId,taskId,stop)=>invoke("shell_task",{tabId,taskId,stop}),
    interrupt: (tabId) => invoke<string>("interrupt", { tabId }),
    stopSession: (tabId) => invoke("stop_session", { tabId }),
    listSessions: () => invoke<SessionSummary[]>("list_sessions"),
    loadSession: (path) => invoke<LoadedSession>("load_session", { path }),
    forkSession: (sessionId, targetUuid) => invoke<LoadedSession>("fork_session", { sessionId, targetUuid }),
    rewindSession: (sessionId, targetUuid, userTurnIndex) =>
      invoke<RewoundSession>("rewind_session", { sessionId, targetUuid, userTurnIndex }),
    renameSession: (sessionId, title) => invoke("rename_session", { sessionId, title }),
    deleteSession: (sessionId) => invoke<boolean>("delete_session", { sessionId }),
    antigravitySkill: (harness, action) => invoke<SkillInstallation>(`antigravity_skill_${action}`, { harness }),
    antigravitySubagentHistory: (harness, sessionId) =>
      invoke<ExternalSubagentUpdate[]>("antigravity_subagent_history", { harness, sessionId }),
    listExtensions: (cwd) => invoke<ExtensionsSnapshot>("list_extensions", { cwd }),
    inspectFile: (path) => invoke<FileMeta>("inspect_file", { path }),
    listProjectFiles: (cwd, query) => invoke<string[]>("list_project_files", { cwd, query }),
    readImageFile: (path) => invoke<ProjectFileImage>("read_image_file", { path }),
    listWorkspaceDir: (cwd, relDir, showHidden) =>
      invoke<WorkspaceFileEntry[]>("list_workspace_dir", { cwd, relDir, showHidden }),
    searchWorkspaceFiles: (cwd, query, showHidden, exactType) =>
      invoke<WorkspaceFileEntry[]>("search_workspace_files", { cwd, query, showHidden, exactType }),
    searchWorkspaceSymbol: (cwd, symbol, mode, opts) =>
      invoke<WorkspaceSymbolMatch[]>("search_workspace_symbol", {
        cwd,
        symbol,
        mode,
        exts: opts?.exts ? [...opts.exts] : null,
        sourcePath: opts?.sourcePath ?? null,
        sourceLine: opts?.sourceLine ?? null,
        ownerType: opts?.ownerType ?? null,
      }),
    readWorkspaceFile: (cwd, relPath) =>
      invoke<WorkspaceFileContent>("read_workspace_file", { cwd, relPath }),
    workspaceFileStamps: (cwd, relPaths) =>
      invoke<(string | null)[]>("workspace_file_stamps", { cwd, relPaths }),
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
    translationCapabilities: () => invoke("translation_capabilities"),
    translateThinking: (request) => invoke("translate_thinking", { request }),
    cancelTranslation: (requestId) => invoke("cancel_translation", { requestId }),
    providerState: () => invoke<ProviderState>("provider_state"),
    providerSaveProfile: (input: ProviderProfileInput) => invoke<ProviderState>("provider_save_profile", { input }),
    providerDeleteProfile: (id: string) => invoke<ProviderState>("provider_delete_profile", { id }),
    providerPreview: (profileId: string | null) => invoke<ProviderPreview>("provider_preview", { profileId }),
    providerApply: (profileId: string) => invoke<ProviderResult>("provider_apply", { profileId }),
    providerRestore: () => invoke<ProviderResult>("provider_restore"),
    gitWorkspaceSnapshot: (cwd: string, maxDepth?: number) =>
      invoke<WorkspaceGitSnapshot>("git_workspace_snapshot", { cwd, maxDepth: maxDepth ?? null }),
    gitCommitContext: (cwd, repoRelPath) => invoke<GitCommitContext>("git_commit_context", { cwd, repoRelPath }),
    gitFileDiff: (cwd: string, repoRelPath: string, filePath: string, staged: boolean, untracked: boolean, commitContext = false) =>
      invoke<GitFileDiff>("git_file_diff", { cwd, repoRelPath, filePath, staged, untracked, commitContext }),
    gitFileAction: (
      cwd: string,
      repoRelPath: string,
      action: "stage" | "unstage" | "discard" | "stageAll" | "unstageAll",
      filePath?: string,
      untracked?: boolean,
    ) =>
      invoke<GitActionResult>("git_file_action", {
        cwd,
        repoRelPath,
        action,
        filePath: filePath ?? null,
        untracked: untracked ?? null,
      }),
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
      }),
    gitIndexStamps: (cwd, repos) => invoke<string[]>("git_index_stamps", { cwd, repos }),
    gitMerge: (cwd, repoRelPath, request) =>
      invoke<MergeConflict | null>("git_merge", { cwd, repoRelPath, request }),
    gitSync: (cwd: string, repoRelPath: string, action: "fetch" | "pull" | "push") =>
      invoke<GitSyncResult>("git_sync", { cwd, repoRelPath, action }),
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
      invoke<GitSyncResult>("git_merge_branch", { cwd, repoRelPath, plan }),
    gitPushPreview: (cwd: string, repoRelPath: string, target: GitPushTarget) =>
      invoke<GitPushPreview>("git_push_preview", { cwd, repoRelPath, target }),
    gitPushTarget: (cwd: string, repoRelPath: string, target: GitPushTarget, expectedHead: string) =>
      invoke<GitSyncResult>("git_push_target", { cwd, repoRelPath, target, expectedHead }),
    gitChangedCount: (cwd: string) => invoke<number>("git_changed_count", { cwd }),
    reviewCaptureTrees: (cwd: string) => invoke<WorkspaceTreeCapture>("review_capture_trees", { cwd }),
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
      }),
    worktreeCandidates: (cwd: string) => invoke<WorktreeCandidates>("worktree_candidates", { cwd }),
    worktreeCreate: (args: WorktreeCreateArgs) => invoke<WorktreeCreateResult>("worktree_create", { args }),
    worktreeStatus: (cwd: string, name: string, branch: string, repos: string[]) =>
      invoke<WorktreeRepoStatus[]>("worktree_status", { cwd, name, branch, repos }),
    worktreeRemove: (args: WorktreeRemoveArgs) => invoke<WorktreeRemoveResult>("worktree_remove", { args }),
    onSessionEvent: (handler) =>
      listen<SessionEventPayload>("session-event", (event) => handler(event.payload)),
    onGuardStatus: (handler) => listen<GuardStatus>("guard-status", (event) => handler(event.payload)),
    onFileDrop: (handler) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "drop") handler(event.payload.paths, event.payload.position);
      }),
    onFileDragState: (handler) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") handler(true);
        else if (event.payload.type === "leave" || event.payload.type === "drop") handler(false);
      }),
  };
}
