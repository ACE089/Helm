import type { HarnessId } from "../harness";

export type UiMode = "default" | "auto" | "acceptEdits" | "plan" | "bypass";

export interface GuardStatus {
  reachable: boolean;
  gateOpen: boolean;
  gateCode: string | null;
  reason: string | null;
  paused: boolean;
  exitCountry: string | null;
  timezone: string | null;
  leaseRemainingSec: number;
  leaseDurationSec: number;
  guardVersion: string | null;
  claudeBin: string | null;
  canLaunch: boolean;
}

export interface SessionSummary {
  harness: HarnessId;
  id: string;
  path: string;
  cwd: string;
  projectName: string;
  title: string;
  modifiedAtMs: number;
}

export interface LoadedSession {
  sessionId: string;
  cwd: string;
  truncated: boolean;
  lines: Record<string, unknown>[];
}

export interface CommandError {
  code: string;
  message: string;
}

export interface ImagePayload {
  mediaType: string;
  data: string;
}

export interface AuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
}

export type PermissionDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message?: string; interrupt?: boolean };

export interface StartSessionArgs {
  tabId: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  mode: UiMode;
  resumeSessionId: string | null;
  forkSession?: boolean;
  noSessionPersistence?: boolean;
  disableTools?: boolean;
  forwardSubagentText?: boolean;
  promptSuggestions?: boolean;
  disableSlashCommands?: boolean;
  strictMcpConfig?: boolean;
  sessionName?: string | null;
}

export interface SkillItem {
  slug: string;
  name: string;
  description: string;
  argumentHint?: string | null;
  scope: string;
  source: string;
}

export interface PluginCommand {
  name: string;
  invocation: string;
  description: string;
}

export interface PluginItem {
  id: string;
  name: string;
  marketplace: string;
  version: string;
  scope: string;
  description?: string | null;
  commands: PluginCommand[];
  skills: SkillItem[];
}

export interface ExtensionsSnapshot {
  skills: SkillItem[];
  plugins: PluginItem[];
}

export interface FileMeta {
  path: string;
  name: string;
  size: number;
  isImage: boolean;
  mediaType?: string | null;
  fileKind: "image" | "video" | "code" | "doc" | "file";
}

export interface RewoundSession {
  sessionId: string | null;
  path: string | null;
}

export interface PermissionRequestEvent {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  description?: string | null;
  decisionReason?: unknown;
  permissionSuggestions?: unknown;
  agentId?: string | null;
}

export type SessionEvent =
  | { kind: "acp_ready"; sessionId: string; loaded: boolean; agentName: string | null; agentVersion: string | null; configOptions: AcpConfigOption[]; supportsImages: boolean }
  | { kind: "acp_update"; update: unknown }
  | { kind: "acp_config"; configOptions: AcpConfigOption[] }
  | { kind: "acp_permission"; requestId: string; toolCall: unknown; options: unknown }
  | { kind: "acp_turn_end"; stopReason: string; usage: unknown | null }
  | { kind: "acp_error"; during: "start" | "prompt" | "config"; code: number | null; message: string; authRequired: boolean }
  | { kind: "cli"; value: Record<string, unknown> }
  | { kind: "init"; response: InitResponse }
  | ({ kind: "permission_request" } & PermissionRequestEvent)
  | { kind: "permission_cancelled"; requestId: string }
  | { kind: "control_error"; requestId: string | null; error: string }
  | { kind: "stderr"; line: string }
  | { kind: "exit"; code: number | null };

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string | null;
  type?: string;
  currentValue: string;
  options: { value: string; name: string; description?: string | null }[];
}

export interface AcpConfigChoice {
  configId: string;
  value: string;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string | null;
}

export interface HarnessStatus {
  id: string;
  label: string;
  installed: boolean;
  binPath: string | null;
  version: string | null;
}

export interface HarnessModelCapability {
  id: string;
  name: string;
  thoughtLevels: string[];
}

export interface HarnessUsage {
  groups: {
    name: string;
    description: string | null;
    buckets: { id: string; name: string; window: string | null; remainingFraction: number; resetTime: string | null }[];
  }[];
}

export interface SessionEventPayload {
  tabId: string;
  event: SessionEvent;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  description?: string;
  supportedEffortLevels?: string[];
}

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
}

export interface InitResponse {
  models?: ModelInfo[];
  commands?: CommandInfo[];
  account?: { tokenSource?: string; apiProvider?: string };
  current_permission_mode?: string;
}

export interface ProjectFileImage extends ImagePayload {
  name: string;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;        // relative to cwd, forward slashes
  isDir: boolean;
  size: number | null; // bytes for files, null for dirs
  isHidden: boolean;
}

export interface WorkspaceFileContent {
  path: string;        // relative to cwd
  name: string;
  size: number;
  isBinary: boolean;
  isImage: boolean;
  truncated: boolean;
  content: string | null;     // UTF-8 text when !isBinary (max 512 KB, UTF-8 char-boundary safe)
  mediaType: string | null;   // MIME for png/jpeg/gif/webp/svg
  imageData: string | null;   // base64 for raster images <= 5 MB
  language: string | null;    // hint e.g. "typescript", "tsx", "rust", "json", "markdown", etc.
}

export type ProviderRoute = "residential" | "direct";

export interface ProviderProfile {
  id: string;
  name: string;
  baseUrl: string;
  host: string;
  loopback: boolean;
  keyTail: string;
  model: string;
  opusModel: string | null;
  sonnetModel: string | null;
  haikuModel: string | null;
  subagentModel: string | null;
  effortLevel: string | null;
  modelCapabilities: string | null;
  apiTimeoutMs: number | null;
  contextWindow: number | null;
  autoCompactWindow: number | null;
  route: ProviderRoute;
}

export interface ProviderProfileInput {
  id: string | null;
  name: string;
  baseUrl: string;
  apiKey: string | null;
  model: string;
  opusModel: string | null;
  sonnetModel: string | null;
  haikuModel: string | null;
  subagentModel: string | null;
  effortLevel: string | null;
  modelCapabilities: string | null;
  apiTimeoutMs: number | null;
  contextWindow: number | null;
  autoCompactWindow: number | null;
  route: ProviderRoute;
}

export interface DiffLine {
  op: "+" | "-" | "~";
  text: string;
  was?: string | null;
}

export interface FileChange {
  path: string;
  created: boolean;
  removed: boolean;
  lines: DiffLine[];
}

export interface ProviderState {
  profiles: ProviderProfile[];
  activeProfileId: string | null;
  appliedAtMs: number | null;
  changes: FileChange[];
  drift: string[];
}

export interface ProviderPreview {
  changes: FileChange[];
  warnings: string[];
}

export interface ProviderResult {
  state: ProviderState;
  warnings: string[];
}

export type GitFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "conflicted";

export interface RepoFileChange {
  path: string;
  oldPath: string | null;
  workspaceRelPath: string;
  status: GitFileStatus;
  staged: boolean;
  additions: number | null;
  deletions: number | null;
  /** Blob id of the working-tree file. Changes whenever its bytes change (null when unknown, e.g. untracked). */
  worktreeHash?: string | null;
}

export interface RepoSummary {
  relPath: string;
  name: string;
  absPath: string;
  branch: string;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: RepoFileChange[];
  unstaged: RepoFileChange[];
  totalChanged: number;
  additions: number;
  deletions: number;
  error: string | null;
}

export interface WorkspaceGitSnapshot {
  cwd: string;
  repos: RepoSummary[];
  totalChangedFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  scannedAtMs: number;
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface GitDiffHunk {
  header: string;
  sectionHeading: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: GitDiffLine[];
}

export interface GitFileDiff {
  repoRelPath: string;
  filePath: string;
  workspaceRelPath: string;
  staged: boolean;
  hunks: GitDiffHunk[];
  additions: number;
  deletions: number;
  firstChangedLine: number;
  isBinary: boolean;
  isTruncated: boolean;
  rawSnippet: string;
}

export interface GitActionResult {
  ok: boolean;
  message: string;
}

export interface GitCommitResult {
  ok: boolean;
  commitHash: string | null;
  message: string;
}

export interface GitSyncResult {
  ok: boolean;
  output: string;
}

// ---------------------------------------------------------------------------
// Review snapshots: non-invasive working-tree checkpoints.
//
// A capture writes the working tree of every repo into a *tree object* through a
// temporary index. It never touches the real index, HEAD, refs, the stash or any
// working file, so it is safe to run at any moment (turn start, turn end, manual).
// ---------------------------------------------------------------------------

/** One repository's working tree captured into a tree object. */
export interface RepoTreeState {
  /** Repo path relative to the workspace cwd ("." = the cwd itself). */
  relPath: string;
  /** HEAD commit id at capture time (null on an unborn branch). */
  head: string | null;
  /** Tree object id of the working tree, tracked + untracked, ignoring .gitignore (null when capture failed). */
  tree: string | null;
  /** Untracked files left out of the tree because they were too large. */
  excludedPaths: string[];
  error: string | null;
}

export interface WorkspaceTreeCapture {
  cwd: string;
  repos: RepoTreeState[];
  capturedAtMs: number;
}

export type TreeDiffStatus = "added" | "deleted" | "modified" | "renamed";

export interface TreeDiffFile {
  /** Path on the target side (the new path for renames), relative to the repo. */
  path: string;
  oldPath: string | null;
  status: TreeDiffStatus;
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
}

export interface TreeDiffFiles {
  repoRelPath: string;
  baseTree: string;
  /** Tree that was actually compared: the caller's tree, or a fresh capture when the caller passed null. */
  targetTree: string;
  files: TreeDiffFile[];
  /** True when the backend stopped listing files before the end. */
  truncated: boolean;
}

export interface TreeFileDiff extends GitFileDiff {
  targetTree: string;
  status: TreeDiffStatus;
}

/** Lines to replace in a working-tree file. Used to revert / re-apply one diff hunk. */
export interface HunkPatchSpec {
  /** Consecutive lines to find (exact match). */
  find: string[];
  /** What they are replaced with. */
  replace: string[];
  /** 1-based line in the current file where `find` is expected to start (best effort hint). */
  hintLine?: number | null;
}

export type HunkApplyCode = "applied" | "not_found" | "ambiguous" | "binary" | "invalid" | "io_error";

export interface HunkApplyResult {
  ok: boolean;
  code: HunkApplyCode;
  message: string;
  /** 1-based line in the updated file where `replace` starts (when applied). */
  appliedAtLine: number | null;
  /** For `not_found`: what the file currently contains around the expected position. */
  nearby: { startLine: number; lines: string[] } | null;
}

export interface TreeRestoreResult {
  ok: boolean;
  message: string;
  repoRelPath: string;
  /** Tree captured right before restoring, i.e. the state that is being left behind. */
  safetyTree: string | null;
  restored: string[];
  removed: string[];
  skipped: { path: string; reason: string }[];
}

export interface WorktreeRepoInfo {
  relPath: string;
  name: string;
  currentBranch: string;
  defaultBase: string | null;
  remoteBranches: string[];
  localBranches: string[];
  error: string | null;
}

export interface WorktreeCandidates {
  cwd: string;
  singleRepo: boolean;
  repos: WorktreeRepoInfo[];
  sharedEntries: string[];
}

export interface WorktreeRepoSelection {
  relPath: string;
  baseRef: string;
}

export interface WorktreeCreateArgs {
  cwd: string;
  name: string;
  branch: string;
  repos: WorktreeRepoSelection[];
  fetch: boolean;
  sharedEntries: string[];
}

export interface WorktreeCreatedRepo {
  relPath: string;
  baseRef: string;
  head: string;
}

export interface WorktreeCreateResult {
  path: string;
  name: string;
  branch: string;
  repos: WorktreeCreatedRepo[];
  linked: string[];
  warnings: string[];
}

export interface WorktreeRepoStatus {
  relPath: string;
  exists: boolean;
  changedFiles: number;
  unpushedCommits: number;
  error: string | null;
}

export interface WorktreeRemoveArgs {
  cwd: string;
  name: string;
  branch: string;
  repos: string[];
  deleteBranch: boolean;
  force: boolean;
}

export interface WorktreeRemoveResult {
  removedDir: boolean;
  warnings: string[];
}

export interface Bridge {
  harnessStatus(harness: string): Promise<HarnessStatus>;
  acpStart(args: { tabId: string; harness: string; cwd: string; resumeSessionId: string | null; resumeWithoutReplay?: boolean; dangerouslySkipPermissions?: boolean; initialConfig: AcpConfigChoice[] }): Promise<void>;
  acpPrompt(tabId: string, text: string, images: ImagePayload[]): Promise<void>;
  acpRespondPermission(tabId: string, requestId: string, optionId: string | null): Promise<void>;
  acpSetConfig(tabId: string, configId: string, value: string): Promise<void>;
  acpCancel(tabId: string): Promise<void>;
  acpStopWait(tabId: string): Promise<boolean>;
  acpListSessions(harness: string): Promise<AcpSessionInfo[]>;
  acpForkSession(harness: string, sessionId: string, cwd: string): Promise<string>;
  harnessModels(harness: string): Promise<HarnessModelCapability[]>;
  harnessUsage(harness: string): Promise<HarnessUsage>;
  acpDeleteSessions(harness: string, sessionIds: string[]): Promise<number>;
  guardStatus(): Promise<GuardStatus>;
  openGuardApp(): Promise<void>;
  guardLoginTerminal(cwd: string): Promise<void>;
  cliAuthStatus(cwd: string): Promise<AuthStatus>;
  cliVersion(cwd: string): Promise<string | null>;
  startSession(args: StartSessionArgs): Promise<void>;
  sendUserMessage(tabId: string, text: string, images: ImagePayload[]): Promise<void>;
  respondPermission(tabId: string, requestId: string, decision: PermissionDecision, rememberTool: boolean): Promise<void>;
  setPermissionMode(tabId: string, mode: UiMode): Promise<void>;
  setModel(tabId: string, model: string | null): Promise<void>;
  interrupt(tabId: string): Promise<string | void>;
  stopSession(tabId: string): Promise<void>;
  listSessions(): Promise<SessionSummary[]>;
  loadSession(path: string): Promise<LoadedSession>;
  forkSession(sessionId: string, targetUuid: string | null): Promise<LoadedSession>;
  rewindSession(sessionId: string, targetUuid: string | null, userTurnIndex: number): Promise<RewoundSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  deleteSession(sessionId: string): Promise<boolean>;
  listExtensions(cwd: string | null): Promise<ExtensionsSnapshot>;
  inspectFile(path: string): Promise<FileMeta>;
  listProjectFiles(cwd: string, query: string): Promise<string[]>;
  readImageFile(path: string): Promise<ProjectFileImage>;
  listWorkspaceDir(cwd: string, relDir: string, showHidden: boolean): Promise<WorkspaceFileEntry[]>;
  searchWorkspaceFiles(cwd: string, query: string, showHidden: boolean): Promise<WorkspaceFileEntry[]>;
  readWorkspaceFile(cwd: string, relPath: string): Promise<WorkspaceFileContent>;
  openExternal(url: string): Promise<void>;
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[]>;
  providerState(): Promise<ProviderState>;
  providerSaveProfile(input: ProviderProfileInput): Promise<ProviderState>;
  providerDeleteProfile(id: string): Promise<ProviderState>;
  providerPreview(profileId: string | null): Promise<ProviderPreview>;
  providerApply(profileId: string): Promise<ProviderResult>;
  providerRestore(): Promise<ProviderResult>;
  gitWorkspaceSnapshot(cwd: string, maxDepth?: number): Promise<WorkspaceGitSnapshot>;
  gitFileDiff(cwd: string, repoRelPath: string, filePath: string, staged: boolean, untracked: boolean): Promise<GitFileDiff>;
  gitFileAction(
    cwd: string,
    repoRelPath: string,
    action: "stage" | "unstage" | "discard" | "stageAll" | "unstageAll",
    filePath?: string,
    untracked?: boolean,
  ): Promise<GitActionResult>;
  gitCommit(
    cwd: string,
    repoRelPath: string,
    message: string,
    stageAllIfEmpty?: boolean,
    files?: string[],
  ): Promise<GitCommitResult>;
  gitSync(cwd: string, repoRelPath: string, action: "fetch" | "pull" | "push"): Promise<GitSyncResult>;
  /**
   * Capture every repo's working tree as tree objects. `targetTree: null` in the calls below means
   * "capture the working tree now".
   */
  reviewCaptureTrees(cwd: string): Promise<WorkspaceTreeCapture>;
  /** Files that differ between two trees of one repo (no hunks). */
  reviewTreeDiffFiles(
    cwd: string,
    repoRelPath: string,
    baseTree: string,
    targetTree: string | null,
  ): Promise<TreeDiffFiles>;
  /** Hunks of one file between two trees. Deleted files (absent on the target side) are all deletions. */
  reviewTreeFileDiff(
    cwd: string,
    repoRelPath: string,
    baseTree: string,
    targetTree: string | null,
    filePath: string,
    oldPath?: string | null,
  ): Promise<TreeFileDiff>;
  /** Replace one run of lines in a working-tree file. Only the working file is written. */
  reviewApplyHunk(cwd: string, workspaceRelPath: string, patch: HunkPatchSpec): Promise<HunkApplyResult>;
  /**
   * Put working files back to a captured tree. Working files only: the index, HEAD and refs stay as they are.
   * `files` limits the operation (null = every differing file). `excludedPaths` were never in the tree and are
   * therefore never deleted.
   */
  reviewRestoreTree(
    cwd: string,
    repoRelPath: string,
    targetTree: string,
    files?: string[] | null,
    excludedPaths?: string[] | null,
  ): Promise<TreeRestoreResult>;
  worktreeCandidates(cwd: string): Promise<WorktreeCandidates>;
  worktreeCreate(args: WorktreeCreateArgs): Promise<WorktreeCreateResult>;
  worktreeStatus(cwd: string, name: string, branch: string, repos: string[]): Promise<WorktreeRepoStatus[]>;
  worktreeRemove(args: WorktreeRemoveArgs): Promise<WorktreeRemoveResult>;
  onSessionEvent(handler: (payload: SessionEventPayload) => void): Promise<() => void>;
  onGuardStatus(handler: (status: GuardStatus) => void): Promise<() => void>;
  onFileDrop(handler: (paths: string[]) => void): Promise<() => void>;
  onFileDragState(handler: (dragging: boolean) => void): Promise<() => void>;
}
