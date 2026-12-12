import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AuthStatus,
  Bridge,
  ExtensionsSnapshot,
  FileMeta,
  GitActionResult,
  GitCommitResult,
  GitCommitContext,
  GitFileDiff,
  GitSyncResult,
  GuardStatus,
  ImagePayload,
  LoadedSession,
  PermissionDecision,
  ProjectFileImage,
  ProviderPreview,
  ProviderProfileInput,
  ProviderResult,
  ProviderState,
  RewoundSession,
  SessionEventPayload,
  SessionSummary,
  StartSessionArgs,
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
  WorkspaceTreeCapture,
} from "./types";

export function createTauriBridge(): Bridge {
  return {
    async openTerminal(cwd, cols, rows) {
      const id = await invoke<number>("terminal_open", { cwd, cols, rows });
      return {
        read: () => invoke<ArrayBuffer>("terminal_read", { id }),
        write: (data) => invoke<void>("terminal_write", { id, data }),
        resize: (cols, rows) => invoke<void>("terminal_resize", { id, cols, rows }),
        close: () => invoke<void>("terminal_close", { id }),
      };
    },
    harnessStatus: (harness) => invoke("harness_status", { harness }),
    acpStart: (args) => invoke("acp_start", { ...args }),
    acpPrompt: (tabId, text, images) => invoke("acp_prompt", { tabId, text, images }),
    acpRespondPermission: (tabId, requestId, optionId) => invoke("acp_respond_permission", { tabId, requestId, optionId }),
    acpSetConfig: (tabId, configId, value) => invoke("acp_set_config", { tabId, configId, value }),
    acpCancel: (tabId) => invoke("acp_cancel", { tabId }),
    acpStopWait: (tabId) => invoke("acp_stop_wait", { tabId }),
    acpListSessions: (harness) => invoke("acp_list_sessions", { harness }),
    acpForkSession: (harness, sessionId, cwd) => invoke("acp_fork_session", { harness, sessionId, cwd }),
    harnessModels: (harness) => invoke("harness_models", { harness }),
    harnessUsage: (harness) => invoke("harness_usage", { harness }),
    acpDeleteSessions: (harness, sessionIds) => invoke("acp_delete_sessions", { harness, sessionIds }),
    guardStatus: () => invoke<GuardStatus>("guard_status"),
    openGuardApp: () => invoke("open_guard_app"),
    guardLoginTerminal: (cwd) => invoke("guard_login_terminal", { cwd }),
    cliAuthStatus: (cwd) => invoke<AuthStatus>("cli_auth_status", { cwd }),
    cliVersion: (cwd) => invoke<string | null>("cli_version", { cwd }),
    startSession: (args: StartSessionArgs) =>
      invoke("start_session", {
        tabId: args.tabId,
        cwd: args.cwd,
        model: args.model,
        effort: args.effort,
        mode: args.mode,
        resumeSessionId: args.resumeSessionId,
        forkSession: args.forkSession ?? false,
        noSessionPersistence: args.noSessionPersistence ?? false,
        disableTools: args.disableTools ?? false,
        forwardSubagentText: args.forwardSubagentText ?? false,
        promptSuggestions: args.promptSuggestions ?? false,
        disableSlashCommands: args.disableSlashCommands ?? false,
        strictMcpConfig: args.strictMcpConfig ?? false,
        sessionName: args.sessionName ?? null,
        pinEffort: args.pinEffort ?? false,
      }),
    sendUserMessage: (tabId, text, images: ImagePayload[]) =>
      invoke("send_user_message", { tabId, text, images }),
    respondPermission: (tabId, requestId, decision: PermissionDecision, rememberTool) =>
      invoke("respond_permission", { tabId, requestId, decision, rememberTool }),
    setPermissionMode: (tabId, mode: UiMode) => invoke("set_permission_mode", { tabId, mode }),
    setModel: (tabId, model) => invoke("set_model", { tabId, model }),
    interrupt: (tabId) => invoke<string>("interrupt", { tabId }),
    stopSession: (tabId) => invoke("stop_session", { tabId }),
    listSessions: () => invoke<SessionSummary[]>("list_sessions"),
    loadSession: (path) => invoke<LoadedSession>("load_session", { path }),
    forkSession: (sessionId, targetUuid) => invoke<LoadedSession>("fork_session", { sessionId, targetUuid }),
    rewindSession: (sessionId, targetUuid, userTurnIndex) =>
      invoke<RewoundSession>("rewind_session", { sessionId, targetUuid, userTurnIndex }),
    renameSession: (sessionId, title) => invoke("rename_session", { sessionId, title }),
    deleteSession: (sessionId) => invoke<boolean>("delete_session", { sessionId }),
    listExtensions: (cwd) => invoke<ExtensionsSnapshot>("list_extensions", { cwd }),
    inspectFile: (path) => invoke<FileMeta>("inspect_file", { path }),
    listProjectFiles: (cwd, query) => invoke<string[]>("list_project_files", { cwd, query }),
    readImageFile: (path) => invoke<ProjectFileImage>("read_image_file", { path }),
    listWorkspaceDir: (cwd, relDir, showHidden) =>
      invoke<WorkspaceFileEntry[]>("list_workspace_dir", { cwd, relDir, showHidden }),
    searchWorkspaceFiles: (cwd, query, showHidden) =>
      invoke<WorkspaceFileEntry[]>("search_workspace_files", { cwd, query, showHidden }),
    readWorkspaceFile: (cwd, relPath) =>
      invoke<WorkspaceFileContent>("read_workspace_file", { cwd, relPath }),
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
    ) =>
      invoke<GitCommitResult>("git_commit", {
        cwd,
        repoRelPath,
        message,
        stageAllIfEmpty: stageAllIfEmpty ?? false,
        files: files ?? null,
      }),
    gitSync: (cwd: string, repoRelPath: string, action: "fetch" | "pull" | "push") =>
      invoke<GitSyncResult>("git_sync", { cwd, repoRelPath, action }),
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
        if (event.payload.type === "drop") handler(event.payload.paths);
      }),
    onFileDragState: (handler) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") handler(true);
        else if (event.payload.type === "leave" || event.payload.type === "drop") handler(false);
      }),
  };
}
