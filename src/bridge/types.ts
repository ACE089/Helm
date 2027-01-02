import type { BuiltinHarnessId, HarnessId, PluginId } from "../harness";
export type { BuiltinHarnessId, HarnessId };
import type { CloudBridge, RemoteSessionMeta } from "../cloud/types";
export type { CloudBridge, RemoteSessionMeta };
import type { TranslationCapabilities, TranslationTarget } from "../translation/config";
import type { UsageHistory } from "../usage";

export type UiMode = "default" | "auto" | "acceptEdits" | "plan" | "bypass";

export interface AppUpdateInfo {
  version: string;
  installed: boolean;
}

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
  customTitle?: boolean;
  harness: HarnessId;
  id: string;
  path: string;
  cwd: string;
  projectName: string;
  title: string;
  modifiedAtMs: number;
  remote?: RemoteSessionMeta;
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
  label?: string;
}

export interface AuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
}

export type PermissionDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message?: string; interrupt?: boolean };

export interface StartSessionArgs {
  router?: boolean;
  tabId: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  mode: UiMode;
  resumeSessionId: string | null;
  forkSession?: boolean;
  noSessionPersistence?: boolean;
  disableTools?: boolean;
  allowQuestions?: boolean;
  forwardSubagentText?: boolean;
  promptSuggestions?: boolean;
  disableSlashCommands?: boolean;
  strictMcpConfig?: boolean;
  sessionName?: string | null;
  /**
   * Keep `effort` even when ~/.claude/settings.json sets `CLAUDE_CODE_EFFORT_LEVEL` (written by a
   * model-source profile with a default thinking level, which otherwise overrides `--effort`).
   * Applies only to the launched process. Nothing on disk is changed.
   */
  pinEffort?: boolean;
  /** Per-process fast mode override passed via `--settings` without touching ~/.claude/settings.json. */
  fastMode?: boolean | null;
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

export interface RegisteredMedia {
  url: string;
  mediaType: string;
  size: number;
  name: string;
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

export type QuestionValue = string | string[] | number | boolean;
export type QuestionResponse = { action: "accept"; content: Record<string, QuestionValue> } | { action: "decline" | "cancel" };
export interface QuestionField {
  id: string;
  question: string;
  description?: string;
  options: { label: string; value: string; description?: string }[];
  type: "string" | "array" | "integer" | "number" | "boolean";
  required: boolean;
  isOther?: boolean;
  isSecret?: boolean;
  default?: QuestionValue;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

export type SkillHost = "claude" | "codex";
export type BuiltinSkillId = "antigravity-subagent" | "helm-automation";
export type SkillTargetHost = "claude" | "codex" | "antigravity" | "kimi" | "pi" | "opencode";
export interface SkillInstallation {
  state: "missing" | "installed" | "updateAvailable" | "conflict";
  path: string;
}

export type AutomationLocation = "global" | "project-local" | "project-shared";
export type AutomationOrigin = "user" | "agent";
export type AutomationTrust = "trusted" | "untrusted" | "changed";
export type AutomationRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "stopped"
  | "timeout"
  | "interrupted";

export interface AutomationParam {
  key: string;
  label: string;
  type: "text" | "select" | "boolean";
  default?: string | boolean;
  options?: string[];
  required?: boolean;
}

export interface ResolvedArtifact {
  raw: string;
  resolvedPath: string;
  exists: boolean;
}

export interface AutomationRun {
  runId: string;
  automationId: string;
  status: AutomationRunStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  params: Record<string, string>;
  outputStartOffset?: number;
}

export interface Automation {
  id: string;
  slug: string;
  name: string;
  description: string;
  command: string;
  cwd: string;
  location: AutomationLocation;
  projectPath?: string;
  file: string;
  params: AutomationParam[];
  env?: Record<string, string>;
  confirm: boolean;
  timeoutMinutes?: number;
  artifacts: string[];
  resolvedArtifacts: ResolvedArtifact[];
  origin: AutomationOrigin;
  trust: AutomationTrust;
  error?: string;
  lastRun?: AutomationRun;
}

export interface AutomationProjectTarget {
  path: string;
  name: string;
  relPath: string;
  isWorkspaceRoot: boolean;
}

export interface AutomationSaveInput {
  id?: string;
  slug?: string;
  location: AutomationLocation;
  projectPath?: string;
  definition: unknown;
}

export interface AutomationRunOutputChunk {
  data: string;
  nextOffset: number;
  truncated: boolean;
  run: AutomationRun;
}

export interface ExternalSubagentUpdate {
  version: 1;
  harness: HarnessId;
  parentSessionId?: string;
  runId: string;
  timestampMs: number;
  name: string;
  status: "started" | "running" | "completed" | "failed" | "interrupted";
  conversationId?: string;
  model?: string;
  effort?: string;
  taskMessage?: string;
  imageCount?: number;
  imageDigests?: string[];
  activity?: "working" | "tool";
  stepIndex?: number;
  stepStatus?: string;
  toolName?: string;
  text?: string;
  summary?: string;
}

export interface HistoryPreviewMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AutoCompactOverride {
  kind: "tokens" | "percent";
  value: number;
}

export type SessionEvent =
  | { kind: "acp_preview"; sessionId: string; messages: HistoryPreviewMessage[] }
  | { kind: "external_subagent"; update: ExternalSubagentUpdate }
  | { kind: "acp_ready"; sessionId: string; loaded: boolean; agentName: string | null; agentVersion: string | null; configOptions: AcpConfigOption[]; supportsImages: boolean; autoCompactOverride?: AutoCompactOverride | null }
  | { kind: "acp_update"; update: unknown }
  | { kind: "acp_config"; configOptions: AcpConfigOption[] }
  | { kind: "acp_permission"; requestId: string; toolCall: unknown; options: unknown }
  | { kind: "acp_question"; requestId: string; message: string; questions: QuestionField[] }
  | { kind: "acp_turn_end"; stopReason: string; usage: unknown | null }
  | { kind: "acp_error"; during: "start" | "prompt" | "config"; code: number | null; message: string; authRequired: boolean }
  | { kind: "cli"; value: Record<string, unknown> }
  | { kind: "init"; response: InitResponse }
  | ({ kind: "permission_request" } & PermissionRequestEvent)
  | { kind: "permission_cancelled"; requestId: string }
  | { kind: "control_error"; requestId: string | null; error: string }
  | { kind: "stderr"; line: string }
  | { kind: "token_speed"; outputTokens: number; durationMs: number }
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

export interface CodexThread {
  customTitle?: boolean;
  id: string;
  cwd: string;
  title: string;
  source: string;
  modifiedAtMs: number;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string | null;
}

export interface SubagentSummary {
  id: string;
  sessionId: string;
  parentSubagentId?: string | null;
  toolUseId?: string | null;
  name: string;
  path?: string | null;
  role?: string | null;
  model?: string | null;
  effort?: string | null;
  status: "running" | "waiting" | "completed" | "interrupted" | "failed";
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
  prompt?: string | null;
  latestActivity?: string | null;
  inspectable: boolean;
}

export interface LoadedSubagentSession {
  protocol: "acp" | "claude";
  subagentId: string;
  sessionId: string;
  name?: string | null;
  path?: string | null;
  role?: string | null;
  model?: string | null;
  effort?: string | null;
  status?: "running" | "waiting" | "completed" | "interrupted" | "failed" | null;
  durationMs?: number | null;
  activeStartedAtMs?: number | null;
  revision?: string | null;
  unchanged?: boolean | null;
  updates: unknown[];
  claudeLines: Record<string, unknown>[];
}

export interface SwarmBoard {
  goal: { title?: string; line?: string };
  tasks: Record<string, string>;
  threads: { id: string; title: string; goal?: string; tasks: string[] }[];
  messages: { seq: number; agent: string; time: string; text: string; kind?: string }[];
}

export interface PluginInfo {
  id: PluginId;
  name: string;
  version: string;
  apiVersion: string;
  source: string;
  root: string;
  enabled: boolean;
  status: "ready" | "disabled" | "reapprove" | "incompatible" | "missing" | "error" | "checking";
  message: string;
  runtime?: { type: "acp" | "adapter"; command: string; args: string[] } | null;
  capabilities: string[];
  settings: { key: string; label: string; type: "string" | "boolean" | "select"; default?: string | boolean; options?: string[] }[];
  values: Record<string, string | boolean>;
  mascot?: unknown;
  mascotError?: string | null;
}

export interface PluginRequest {
  action: "list" | "probe" | "import" | "update" | "enable" | "disable" | "save" | "remove";
  id?: PluginId;
  source?: string;
  values?: PluginInfo["values"];
  runtime?: PluginInfo["runtime"];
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
  defaultEffort?: string;
  supportsFast?: boolean;
}

export interface HarnessCatalogResponse {
  models: HarnessModelCapability[];
  defaultMode?: string;
  defaultModel?: string;
}

export interface HarnessCatalogChangedPayload {
  harness: string;
  cwd?: string;
}

export interface CommitCleanupWarningPayload {
  harness: string;
  message: string;
}

export interface HarnessUsage {
  groups: {
    name: string;
    description: string | null;
    buckets: { id: string; name: string; window: string | null; remainingFraction: number; resetTime: string | null }[];
  }[];
}

export interface HarnessUpdateCheck {
  id: HarnessId;
  name: string;
  installed: boolean;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  canUpdate?: boolean;
  releaseUrl: string;
  error: string | null;
}

export interface HarnessUpdateResult {
  id: HarnessId;
  success: boolean;
  previousVersion: string | null;
  newVersion: string | null;
  message: string | null;
  canFallbackDirect?: boolean;
  canRetryWithoutTimeout?: boolean;
}

export interface HarnessUpdateProgress {
  id: HarnessId;
  detail: string;
}

export interface HarnessRunUpdateOptions {
  targetVersion?: string | null;
  bypassGuard?: boolean;
  noTimeout?: boolean;
}

export interface UsagePricingEntry {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsagePricingCatalog {
  asOf: string;
  checkedAtMs: number;
  fromCache: boolean;
  refreshed: boolean;
  models: Record<string, UsagePricingEntry>;
}

export interface HarnessChangelog {
  id: HarnessId;
  version: string | null;
  notes: string | null;
  releaseUrl: string;
  error: string | null;
}

export interface SessionEventPayload {
  tabId: string;
  event: SessionEvent;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  resolvedModel?: string;
  description?: string;
  supportedEffortLevels?: string[];
  supportsFastMode?: boolean;
}

export interface CommandInfo {
  kind?: "skill";
  name: string;
  description: string;
  argumentHint?: string;
}

export interface InitResponse {
  models?: ModelInfo[];
  commands?: CommandInfo[];
  account?: { tokenSource?: string; apiProvider?: string };
  current_permission_mode?: string;
  fast_mode_state?: string;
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

export type SymbolCallKind =
  | "constant"
  | "instance"
  | "static"
  | "unqualified"
  | "this"
  | "super"
  | "method_ref"
  | "chained"
  | "inherited";

export interface WorkspaceSymbolMatch {
  path: string;
  name: string;
  line: number;
  lineText: string;
  matchStart: number;
  matchEnd: number;
  isDeclaration: boolean;
  ownerType?: string;
  confidence?: "exact" | "possible";
}

export interface SearchWorkspaceSymbolOpts {
  exts?: readonly string[];
  sourcePath?: string;
  sourceLine?: number;
  ownerType?: string;
  ownerPackage?: string;
  arity?: number;
  receiverExpr?: string;
  callKind?: SymbolCallKind;
}

export interface QuickOpenContext {
  recent: string[];
  changed: string[];
}

export interface WorkspaceTextMatch {
  /** One-based UTF-16 column in the original line, before trimming the preview. */
  column?: number;
  path: string;
  name: string;
  line: number;
  lineText: string;
  matchStart: number;
  matchEnd: number;
}

export interface WorkspaceTextSearchResult {
  matches: WorkspaceTextMatch[];
  truncated: boolean;
}

export interface SearchWorkspaceTextOpts {
  requestId?: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  showHidden?: boolean;
}

export interface ExternalDependencyEntry {
  name: string;
  path: string;
  displayPath: string;
  origin: string;
  ecosystem: ExternalDependencyEcosystem;
  isDecompiled: boolean;
}

export interface WorkspaceFileWriteResult {
  path: string;
  size: number;
  stamp: string | null;
}

export interface AcpGenerateCommitMessageParams {
  harness: "codex" | "antigravity";
  effort?: string | null;
  requestId: string;
  tabId?: string;
  cwd: string;
  prompt: string;
  model?: string | null;
}

export type ExternalDependencyEcosystem = "jvm" | "rust" | "python" | "node" | "go";

export interface ExternalDependencyQuery {
  ecosystem: ExternalDependencyEcosystem;
  specifier: string;
  symbol?: string;
  extraPackages?: string[];
  sourcePath: string;
}

export interface ResolvedExternalDependency {
  path: string;
  content: WorkspaceFileContent;
  line?: number | null;
}

export interface WorkspaceFileContent {
  path: string;        // relative to cwd
  name: string;
  size: number;
  isBinary: boolean;
  isImage: boolean;
  truncated: boolean;
  content: string | null;     // UTF-8 text when !isBinary (max 2 MB, UTF-8 char-boundary safe)
  mediaType: string | null;   // MIME for raster images and svg
  imageData: string | null;   // base64 for inline raster images <= 5 MB
  language: string | null;    // hint e.g. "typescript", "tsx", "rust", "json", "markdown", etc.
  stamp?: string | null;      // lightweight metadata stamp (mtime + size + inode) for change detection
  mediaUrl?: string | null;   // helm-media:// streaming URL for images, video, audio, pdf, and svg
  previewUrl?: string | null; // helm-preview:// sandboxed preview URL for HTML documents
  absPath?: string | null;    // canonical absolute path for media open/reveal actions
  originLabel?: string | null;
  isDecompiled?: boolean | null;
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
  settingsFingerprint?: string;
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

export interface MergeConflict {
  version: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  hasOurs: boolean;
  hasTheirs: boolean;
  working: string | null;
  binary: boolean;
}

export type MergeResolution = { kind: "text"; text: string } | { kind: "ours" | "theirs" };
export type MergeRequest =
  | { kind: "read"; path: string }
  | { kind: "resolve"; path: string; version: string; result: MergeResolution }
  | { kind: "finish"; head: string; stamp: string; message: string }
  | { kind: "abort"; head: string; stamp: string };

export interface RepoSummary {
  mergeHead?: string | null;
  indexStamp?: string;
  stashCount?: number;
  relPath: string;
  name: string;
  absPath: string;
  branch: string;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  unpushedCommits: number;
  hasHead: boolean;
  staged: RepoFileChange[];
  unstaged: RepoFileChange[];
  totalChanged: number;
  additions: number;
  deletions: number;
  error: string | null;
}

export interface GitStashEntry {
  index: number;
  oid: string;
  subject: string;
  timestamp: number;
}

export type GitStashRequest =
  | { kind: "push"; stamp: string; message: string; includeUntracked: boolean; paths: string[] }
  | { kind: "pop"; stamp: string; index: number; oid: string; keep: boolean }
  | { kind: "drop"; index: number; oid: string };

export type GitResetMode = "soft" | "mixed" | "hard";

export interface GitCommitRef {
  name: string;
  kind: "local" | "remote" | "tag";
}

export interface GitCommitItem {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authoredAtMs: number;
  parents: string[];
  refs: GitCommitRef[];
  pushed: boolean;
  isHead: boolean;
  isMine?: boolean;
}

export interface GitCommitLogOptions {
  excludeRefs?: readonly string[];
  firstParent?: boolean;
}

export interface GitCommitLogPage {
  /** Selected branch tip. head and branch always describe the checkout. */
  tip: string | null;
  head: string | null;
  branch: string;
  detached: boolean;
  upstream: string | null;
  unpushedCommits: number;
  commits: GitCommitItem[];
  hasMore: boolean;
  hasEarlier?: boolean;
  hasCurrentUser?: boolean;
  hasUncommittedChanges: boolean;
  operationInProgress: boolean;
}

export interface GitCommitFileStat {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  additions: number | null;
  deletions: number | null;
}

export interface GitCommitDetail {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authoredAtMs: number;
  parents: string[];
  files: GitCommitFileStat[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  resetImpact: {
    head: string;
    target: string;
    count: number;
    pushedCount: number;
  } | null;
}

export interface WorkspaceGitSnapshot {
  cwd: string;
  repos: RepoSummary[];
  totalChangedFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  scannedAtMs: number;
}

export interface WorkspaceGitFileStatuses {
  files: Record<string, GitFileStatus>;
  repoStamps: Record<string, string>;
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

export interface GitCommitContext {
  recentCommits: string[];
  conventions: [string, string][];
}

export interface GitBlameRange {
  startLine: number;
  lineCount: number;
  author: string;
  authorTime: number;
  hash: string;
  summary: string;
}

export interface GitDiffBlame {
  old: GitBlameRange[];
  new: GitBlameRange[];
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
  /** Full pre-image blob OID parsed from `git diff --full-index`, used to reject stale context reads. */
  oldBlobOid?: string | null;
  /** Pre-image repo-relative path (differs from `filePath` for renames). */
  oldPath?: string | null;
}

export type GitDiffContextSource =
  | { kind: "workspace"; staged: boolean; oldPath?: string | null }
  | { kind: "tree"; baseTree: string; oldPath?: string | null };

export interface GitDiffContextLines {
  lines: string[];
  startLine: number;
  endLine: number;
  totalLines: number;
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

export interface GitBranchInfo extends WorktreeRepoInfo {
  remotes: string[];
  pushRemote: string | null;
  occupied: string[];
  upstream: string | null;
  defaultBranches: string[];
  refActivityMs?: Record<string, number>;
}

export interface GitCreatePlan {
  branch: string;
  baseRef: string;
  checkout: boolean;
}

export interface GitMergePlan {
  branch: string;
  source: string;
  head: string;
  sourceOid: string;
}

export interface GitMergePreview {
  plan: GitMergePlan;
  count: number;
  commits: { hash: string; subject: string }[];
  files: number;
  fastForward: boolean;
  conflicts: string[] | null;
}

export interface GitPushTarget {
  branch: string;
  remote: string;
  target: string;
  track: boolean;
}

export interface GitPushPreview {
  exists: boolean;
  count: number;
  commits: { hash: string; subject: string }[];
  behind: number;
  head: string | null;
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
  baseTree?: string;
  targetTree: string;
  status: TreeDiffStatus;
}

export type GitBranchTip = Pick<GitCommitItem, "hash" | "shortHash" | "subject" | "authorName" | "authoredAtMs">;

export interface GitBranchComparison extends TreeDiffFiles {
  commitCount: number;
  /** Selected refs, even when the diff starts at an earlier common ancestor. */
  baseTip: GitBranchTip;
  targetTip: GitBranchTip;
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

export interface TerminalGitContext {
  commands: string[];
  remotes: string[];
  branches: string[];
  remoteBranches: string[];
  tags: string[];
  ancestors: string[];
}

export interface TerminalPathEntry {
  name: string;
  isDir: boolean;
}

export interface TerminalShellEditingState {
  foreground: boolean;
  digitArgument: boolean;
}

export interface TerminalSession {
  pathEntries(directory: string, prefix: string, directoriesOnly: boolean): Promise<TerminalPathEntry[]>;
  gitContext(): Promise<TerminalGitContext | null>;
  shellEditingState(): Promise<TerminalShellEditingState>;
  read(): Promise<ArrayBuffer>;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  close(): Promise<void>;
}

export type RouterMemoryArgs = {path: string; protectedPaths: string[]; file?: string; text?: string; expected?: string};
export type RouterMode = "dispatch" | "summary";
export interface RouterCall {
  tabId: string;
  requestId: string;
  tool: string;
  arguments: Record<string, unknown>;
}
export interface HistoryTarget {
  sessionId: string;
  harness: "claude" | "codex" | "antigravity";
  nativeId: string;
  path?: string;
}
export interface RouterHistory {
  covered: string[];
  unavailable: string[];
  matches: { sessionId: string; snippet: string; role: "user" | "assistant"; turnIndex?: number; turnId?: string; timestamp?: string }[];
}

export interface HarnessAuthChangedPayload {
  harness: string;
  generation: number;
}

export interface Bridge extends CloudBridge {
  routerWorkspaceDefault(): Promise<string>;
  routerWorkspaceSetup(args: {parent: string; name?: string; existing: boolean; protectedPaths: string[]}): Promise<string>;
  routerWorkspaceValidate(path: string, protectedPaths: string[], apply: boolean): Promise<{path: string; updates: string[]}>;
  routerMemory(args: RouterMemoryArgs): Promise<{files: string[]; text: string; sensitive?: boolean}>;
  routerSearchHistory(query: string, sessions: HistoryTarget[], recent?: boolean, fullText?: boolean, requestId?: string): Promise<RouterHistory>;
  cancelSessionHistorySearch(requestId: string): Promise<void>;
  onRouterCall(handler: (event: RouterCall) => void): Promise<() => void>;
  routerReply(tabId: string, requestId: string, result: unknown, isError: boolean): Promise<void>;
  openTerminal(cwd: string, cols: number, rows: number): Promise<TerminalSession>;
  pluginManage(request: PluginRequest): Promise<PluginInfo[]>;
  harnessStatus(harness: string): Promise<HarnessStatus>;
  acpStart(args: { tabId: string; harness: string; cwd: string; router?: boolean; resumeSessionId: string | null; resumeWithoutReplay?: boolean; dangerouslySkipPermissions?: boolean; initialConfig: AcpConfigChoice[] }): Promise<void>;
  acpPrompt(tabId: string, text: string, images: ImagePayload[], routerMode?: RouterMode): Promise<void>;
  acpSteer(tabId: string, text: string, images: ImagePayload[]): Promise<void>;
  acpRespondPermission(tabId: string, requestId: string, optionId: string | null): Promise<void>;
  acpAnswerForm(tabId: string, requestId: string, response: QuestionResponse): Promise<void>;
  codexAnswer(tabId: string, requestId: string, answers: Record<string, string> | null, followUp: boolean): Promise<void>;
  acpSetConfig(tabId: string, configId: string, value: string): Promise<void>;
  acpCancel(tabId: string): Promise<void>;
  acpStopWait(tabId: string): Promise<boolean>;
  codexHistory(query: { ids?: string[]; cursor?: string; search?: string; recent: boolean }): Promise<{ data: CodexThread[]; nextCursor: string | null }>;
  acpListSessions(harness: string): Promise<AcpSessionInfo[]>;
  codexRevert(tabId: string, sessionId: string, turnId: string): Promise<void>;
  acpGenerateCommitMessage(params: AcpGenerateCommitMessageParams): Promise<string>;
  acpCancelCommitMessage(requestId: string): Promise<void>;
  onCommitCleanupWarning?(handler: (payload: CommitCleanupWarningPayload) => void): Promise<() => void>;
  acpForkSession(harness: string, sessionId: string, cwd: string, messageId?: string): Promise<string>;
  listSlashCommands(harness: string, cwd: string): Promise<CommandInfo[]>;
  harnessModels(harness: string): Promise<HarnessModelCapability[]>;
  harnessCatalog(harness: string, cwd?: string): Promise<HarnessCatalogResponse>;
  watchHarnessCatalog?(harness: string, cwd: string): Promise<void>;
  onHarnessCatalogChanged?(handler: (payload: HarnessCatalogChangedPayload) => void): Promise<() => void>;
  harnessUsage(harness: string, force?: boolean): Promise<HarnessUsage>;
  checkHarnessAuth?(harness: string, verify?: boolean): Promise<boolean>;
  onHarnessAuthChanged?(handler: (payload: HarnessAuthChangedPayload) => void): Promise<() => void>;
  usageHistory(): Promise<UsageHistory>;
  usagePricingCatalog?(force?: boolean): Promise<UsagePricingCatalog>;
  pluginUsageHistory(id: PluginId): Promise<{ at: number; tokens: number }[]>;
  checkAppUpdate(): Promise<AppUpdateInfo | null>;
  installAppUpdate(version: string, progress: (percent: number) => void): Promise<void>;
  restartAfterUpdate(): Promise<void>;
  harnessCheckUpdates(harnesses?: HarnessId[]): Promise<HarnessUpdateCheck[]>;
  harnessRunUpdate(harness: HarnessId, options?: HarnessRunUpdateOptions): Promise<HarnessUpdateResult>;
  onHarnessUpdateProgress?(handler: (event: HarnessUpdateProgress) => void): Promise<() => void>;
  harnessChangelog(harness: HarnessId, targetVersion?: string | null): Promise<HarnessChangelog>;
  acpDeleteSessions(harness: string, sessionIds: string[]): Promise<number>;
  listSubagents?(harness: string, sessionId: string, cwd: string, tabId?: string): Promise<SubagentSummary[]>;
  loadSubagentSession?(
    harness: string,
    parentSessionId: string,
    subagentSessionId: string,
    cwd: string,
    tabId?: string,
    ifNoneMatch?: string | null,
  ): Promise<LoadedSubagentSession>;
  getSwarmBoard?(sessionId: string): Promise<SwarmBoard | null>;
  initClaudeMode(existingInstall: boolean): Promise<boolean>;
  waitForScheduleMinute(): Promise<void>;
  setClaudeGuardEnabled(enabled: boolean): Promise<void>;
  localClaudeBin(): Promise<string | null>;
  guardStatus(): Promise<GuardStatus>;
  openGuardApp(): Promise<void>;
  claudeLoginTerminal(cwd: string): Promise<void>;
  cliAuthStatus(cwd: string): Promise<AuthStatus>;
  cliVersion(cwd: string): Promise<string | null>;
  startSession(args: StartSessionArgs): Promise<void>;
  sendUserMessage(tabId: string, text: string, images: ImagePayload[], routerMode?: RouterMode): Promise<void>;
  respondPermission(tabId: string, requestId: string, decision: PermissionDecision, rememberTool: boolean): Promise<void>;
  setPermissionMode(tabId: string, mode: UiMode): Promise<void>;
  setModel(tabId: string, model: string | null): Promise<void>;
  setFastMode?(tabId: string, enabled: boolean): Promise<boolean>;
  /** The end of a Claude background command's log file, also after the command has finished. */
  readTaskOutput?(path: string, taskId: string): Promise<{ output: string; truncated: boolean }>;
  shellTask?(tabId:string,taskId:string,stop:boolean): Promise<{output?:string;truncated?:boolean}>;
  interrupt(tabId: string): Promise<string | void>;
  stopSession(tabId: string): Promise<void>;
  listSessions(): Promise<SessionSummary[]>;
  loadSession(path: string): Promise<LoadedSession>;
  resolveSessionPath?(harness: HarnessId, sessionId: string, hintPath?: string | null): Promise<string | null>;
  forkSession(sessionId: string, targetUuid: string | null): Promise<LoadedSession>;
  rewindSession(sessionId: string, targetUuid: string | null, userTurnIndex: number, userTurnsFromEnd?: number | null): Promise<RewoundSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  deleteSession(sessionId: string): Promise<boolean>;
  antigravitySkill(harness: SkillHost, action: "status" | "install" | "uninstall"): Promise<SkillInstallation>;
  builtinSkill(
    skill: BuiltinSkillId,
    host: SkillTargetHost,
    action: "status" | "install" | "uninstall",
  ): Promise<SkillInstallation>;
  automationsList(projectPaths: string[]): Promise<Automation[]>;
  automationsProjectTargets(cwd: string): Promise<AutomationProjectTarget[]>;
  automationSave(input: AutomationSaveInput, projectPaths?: string[]): Promise<Automation>;
  automationDelete(id: string, projectPaths?: string[]): Promise<void>;
  automationTrust(id: string, projectPaths?: string[]): Promise<Automation>;
  automationRun(
    id: string,
    params: Record<string, string>,
    projectPaths?: string[],
  ): Promise<AutomationRun>;
  automationStop(runId: string): Promise<void>;
  automationRuns(id: string): Promise<AutomationRun[]>;
  automationRunOutput(runId: string, offset: number): Promise<AutomationRunOutputChunk>;
  revealPath(path: string): Promise<void>;
  onAutomationsChanged(handler: () => void): Promise<() => void>;
  onAutomationRunUpdated(handler: (run: AutomationRun) => void): Promise<() => void>;
  antigravitySubagentHistory(harness: SkillHost, sessionId: string): Promise<ExternalSubagentUpdate[]>;
  listExtensions(cwd: string | null): Promise<ExtensionsSnapshot>;
  inspectFile(path: string): Promise<FileMeta>;
  listProjectFiles(cwd: string, query: string): Promise<string[]>;
  readImageFile(path: string): Promise<ProjectFileImage>;
  registerMediaFile?(path: string): Promise<RegisteredMedia>;
  openMediaFile?(path: string): Promise<void>;
  copyImageToClipboard?(input: { path?: string; data?: string; mediaType?: string }): Promise<void>;
  listWorkspaceDir(cwd: string, relDir: string, showHidden: boolean): Promise<WorkspaceFileEntry[]>;
  cancelFileSearch?(requestId: string): Promise<void>;
  searchWorkspaceFiles(
    cwd: string, query: string, showHidden: boolean, exactType?: boolean,
    options?: QuickOpenContext & { requestId: string },
  ): Promise<WorkspaceFileEntry[]>;
  searchWorkspaceText?(
    cwd: string,
    query: string,
    opts?: SearchWorkspaceTextOpts,
  ): Promise<WorkspaceTextSearchResult>;
  searchExternalDependencies?(
    cwd: string,
    query: string,
    requestId?: string,
  ): Promise<ExternalDependencyEntry[]>;
  searchWorkspaceSymbol?(
    cwd: string,
    symbol: string,
    mode: "usages" | "declarations",
    opts?: SearchWorkspaceSymbolOpts,
  ): Promise<WorkspaceSymbolMatch[]>;
  readWorkspaceFile(cwd: string, relPath: string): Promise<WorkspaceFileContent>;
  writeWorkspaceFile?(
    cwd: string,
    relPath: string,
    content: string,
    expectedStamp?: string | null,
  ): Promise<WorkspaceFileWriteResult>;
  workspaceFileStamps?(cwd: string, relPaths: string[]): Promise<(string | null)[]>;
  resolveExternalDependency?(
    cwd: string,
    query: ExternalDependencyQuery,
  ): Promise<ResolvedExternalDependency | null>;
  revealInFinder?(cwd: string, relPath: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[]>;
  translationCapabilities(): Promise<TranslationCapabilities>;
  translateThinking(
    request: TranslationTarget & {
      requestId: string;
      text: string;
      allowDownloadPrompt?: boolean;
      probeOnly?: boolean;
    },
  ): Promise<string>;
  cancelTranslation(requestId: string): Promise<void>;
  providerState(): Promise<ProviderState>;
  providerSaveProfile(input: ProviderProfileInput): Promise<ProviderState>;
  providerDeleteProfile(id: string): Promise<ProviderState>;
  providerPreview(profileId: string | null): Promise<ProviderPreview>;
  providerApply(profileId: string): Promise<ProviderResult>;
  providerRestore(): Promise<ProviderResult>;
  gitWorkspaceSnapshot(cwd: string, maxDepth?: number): Promise<WorkspaceGitSnapshot>;
  gitWorkspaceFileStatuses?(cwd: string, maxDepth?: number): Promise<WorkspaceGitFileStatuses>;
  gitCommitContext(cwd: string, repoRelPath: string): Promise<GitCommitContext>;
  gitFileDiff(cwd: string, repoRelPath: string, filePath: string, staged: boolean, untracked: boolean, commitContext?: boolean): Promise<GitFileDiff>;
  gitFileBlame?(cwd: string, relPath: string): Promise<GitBlameRange[]>;
  gitDiffBlame?(cwd: string, repoRelPath: string, filePath: string, source: GitDiffContextSource | null, expectedOldBlobOid: string | null, hunks: GitDiffHunk[]): Promise<GitDiffBlame>;
  gitDiffContextLines(
    cwd: string,
    repoRelPath: string,
    filePath: string,
    source: GitDiffContextSource,
    startLine: number,
    endLine: number,
    expectedOldBlobOid?: string | null,
  ): Promise<GitDiffContextLines>;
  gitFileAction(
    cwd: string,
    repoRelPath: string,
    action: "stage" | "unstage" | "discard" | "delete" | "stageAll" | "unstageAll",
    filePath?: string,
    untracked?: boolean,
    expectedWorktreeHash?: string | null,
  ): Promise<GitActionResult>;
  gitCommit(
    cwd: string,
    repoRelPath: string,
    message: string,
    stageAllIfEmpty?: boolean,
    files?: string[],
    expectedBranch?: string,
  ): Promise<GitCommitResult>;
  gitIndexStamps(cwd: string, repos: string[]): Promise<string[]>;
  gitStashList(cwd: string, repoRelPath: string): Promise<GitStashEntry[]>;
  gitStash(cwd: string, repoRelPath: string, request: GitStashRequest): Promise<GitActionResult>;
  gitMerge(cwd: string, repoRelPath: string, request: MergeRequest): Promise<MergeConflict | null>;
  gitSync(cwd: string, repoRelPath: string, action: "fetch" | "pull" | "push"): Promise<GitSyncResult>;
  gitBranches(cwd: string, repoRelPath: string): Promise<GitBranchInfo>;
  gitPrepareBranch(cwd: string, repoRelPath: string, plan: GitCreatePlan): Promise<string>;
  gitCreateBranch(cwd: string, repoRelPath: string, plan: GitCreatePlan, oid: string): Promise<void>;
  gitSwitchBranch(cwd: string, repoRelPath: string, refName: string): Promise<void>;
  gitMergePreview(cwd: string, repoRelPath: string, branch: string, source: string): Promise<GitMergePreview>;
  gitMergeBranch(cwd: string, repoRelPath: string, plan: GitMergePlan): Promise<GitSyncResult>;
  gitPushPreview(cwd: string, repoRelPath: string, target: GitPushTarget): Promise<GitPushPreview>;
  gitPushTarget(cwd: string, repoRelPath: string, target: GitPushTarget, expectedHead: string): Promise<GitSyncResult>;
  gitCommitLog(
    cwd: string,
    repoRelPath: string,
    limit?: number,
    skip?: number,
    targetRef?: string,
    options?: GitCommitLogOptions,
  ): Promise<GitCommitLogPage>;
  gitCompareBranch(cwd: string, repoRelPath: string, baseRef: string, targetRef: string): Promise<GitBranchComparison>;
  gitCommitDetail(cwd: string, repoRelPath: string, hash: string): Promise<GitCommitDetail>;
  gitResetCommit(
    cwd: string,
    repoRelPath: string,
    targetHash: string,
    mode: GitResetMode,
    expectedHead: string,
    expectedBranch?: string | null,
  ): Promise<GitActionResult>;
  gitRevertCommit(
    cwd: string,
    repoRelPath: string,
    targetHash: string,
    expectedHead: string,
    expectedBranch?: string | null,
  ): Promise<GitCommitResult>;
  gitChangedCount(cwd: string): Promise<number>;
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
  onFileDrop(handler: (paths: string[], position?: { x: number; y: number }) => void): Promise<() => void>;
  onFileDragState(handler: (dragging: boolean, position?: { x: number; y: number }) => void): Promise<() => void>;
  setWindowMaterial?(glass: boolean, dark: boolean, onFullscreen: (fullscreen: boolean) => void): Promise<boolean>;
  setSleepPrevention?(runningTasks: boolean, scheduledMessages: boolean): Promise<void>;
}
