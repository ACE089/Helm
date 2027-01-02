import type { HarnessId } from "../harness";

// ---------------------------------------------------------------------------
// Stable Cloud IDs (never derived from mutable SSH aliases or display paths)
// ---------------------------------------------------------------------------

export type HostId = string;
export type ProjectId = string;
export type WorkspaceCopyId = string;
export type RepoId = string;
export type WorkflowId = string;
export type WorkflowVersionId = string;
export type RunId = string;
export type StepId = string;
export type NodeId = string;
export type EdgeId = string;
export type ApprovalId = string;
export type RequestId = string;
export type SnapshotId = string;
export type RestorePointId = string;

// ---------------------------------------------------------------------------
// Canonical Enums (1:1 with helm-core::protocol, camelCase JSON)
// ---------------------------------------------------------------------------

export type IsolationMode = "osSandbox" | "singleUserScrubbed";

export type HostConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "degraded"
  | "error";

export type WorkspaceEntryMode =
  | "continueInCloud"
  | "startFromGit"
  | "openRemoteDir"
  | "createFromFolder";

export type WorkspaceKind = "gitSingle" | "gitMultiRepo" | "plainFolder";

export type SyncDirection = "toRemote" | "toLocal";

export type SyncDiffKind =
  | "serverOnly"
  | "localOnly"
  | "identical"
  | "autoMergeable"
  | "textConflict"
  | "deleteModifyConflict"
  | "binaryConflict"
  | "caseCollision"
  | "ambiguousRename";

export type SyncResolutionAction =
  | "apply"
  | "skip"
  | "keepLocal"
  | "keepRemote"
  | "saveCopy"
  | "useMerged"
  | "confirmDelete";

export type WorkflowTemplateId =
  | "overnightDev"
  | "scheduledCheck"
  | "folderProcess"
  | "blank";

export type PublishMode =
  | "keepChanges"
  | "commitAwaitReview"
  | "autoPushNewBranch";

export type WorkflowNodeKind =
  | "trigger"
  | "workspace"
  | "agent"
  | "test"
  | "review"
  | "parallel"
  | "join"
  | "changeCheck"
  | "commit"
  | "push"
  | "saveSnapshot"
  | "report";

export type WorkflowEdgeCondition =
  | "always"
  | "onSuccess"
  | "onFailure"
  | "onApproved"
  | "onRework"
  | "onChanges"
  | "onNoChanges";

export type MisfirePolicy = "skip" | "catchUpOnce";

export type OverlapPolicy = "skip" | "queue" | "cancelPrevious";

export type ApprovalCategory =
  | "permission"
  | "businessQuestion"
  | "credentialExpired"
  | "publishScope";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "stale"
  | "cancelled";

export type RunStatus =
  | "queued"
  | "running"
  | "waitingApproval"
  | "succeeded"
  | "partialSuccess"
  | "failed"
  | "cancelled"
  | "pendingVerification";

export type StepAttemptStatus =
  | "pending"
  | "running"
  | "waitingApproval"
  | "succeeded"
  | "skipped"
  | "failed"
  | "cancelled"
  | "reworkTriggered";

export type RequestReceiptStatus =
  | "confirmed"
  | "pendingVerification"
  | "failed";

export type AgentReadiness =
  | "ready"
  | "needsLogin"
  | "uncheckable"
  | "unsupported";

export type RemoteAgentId = "codex" | "claude" | "opencode" | "pi" | "kimi";

export type RemotePermissionMode = "readOnly" | "review" | "acceptEdits" | "default";

export type AgentConfigScope = "host" | "project" | "workflow";

// ---------------------------------------------------------------------------
// Remote Session & Workspace Reference (shared with app-store & persistence)
// ---------------------------------------------------------------------------

export interface RemoteSessionMeta {
  hostId: HostId;
  workspaceCopyId: WorkspaceCopyId;
  hostLabel: string;
  remotePath: string;
}

export type WorkspaceTarget =
  | { kind: "local"; cwd: string }
  | { kind: "remote"; hostId: HostId; workspaceCopyId: WorkspaceCopyId; cwd: string };

export type CloudSection = "workspaces" | "workflows" | "runs" | "hosts";

export interface CloudNavigationTarget {
  section?: CloudSection;
  hostId?: HostId;
  workspaceCopyId?: WorkspaceCopyId;
  workflowId?: WorkflowId;
  runId?: RunId;
  approvalId?: ApprovalId;
  localProjectCwd?: string;
  action?: "continueInCloud" | "compare" | "send" | "pull" | "newWorkflow";
}

// ---------------------------------------------------------------------------
// Hosts & Capabilities
// ---------------------------------------------------------------------------

export interface HostSshConfig {
  sshTarget: string;
  port?: number | null;
  user?: string | null;
  identityFile?: string | null;
  jumpHost?: string | null;
  remoteBinPath?: string | null;
  stateDir?: string | null;
}

export interface HostCapabilities {
  os: "linux" | "macos" | "unknown";
  arch: string;
  hostVersion: string;
  protocolVersion: number;
  systemdUserAvailable: boolean;
  lingerEnabled: boolean | null;
  lingerDetail?: string | null;
  serviceActive: boolean;
  gitAvailable: boolean;
  gitVersion?: string | null;
  diskFreeBytes?: number | null;
  isolationMode: IsolationMode;
  isolationDetail?: string | null;
  supportedAgents: RemoteAgentId[];
  guardAvailable: boolean;
  systemUser?: string | null;
  servicePath?: string | null;
}

export interface CloudHost {
  hostId: HostId;
  label: string;
  ssh: HostSshConfig;
  connectionState: HostConnectionState;
  /**
   * Single-user hosts default to false (commit-only); must be explicitly opted
   * into after acknowledging the single-UID risk notice.
   */
  allowSingleUserAutoPush: boolean;
  maxPermissionCeiling: RemotePermissionMode;
  capabilities?: HostCapabilities | null;
  lastError?: string | null;
  lastConnectedAtMs?: number | null;
  lastEventSeq: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CloudHostInput {
  label: string;
  ssh: HostSshConfig;
  allowSingleUserAutoPush?: boolean;
  maxPermissionCeiling?: RemotePermissionMode;
}

export interface CloudHostPatch {
  hostId: HostId;
  label?: string;
  ssh?: HostSshConfig;
  allowSingleUserAutoPush?: boolean;
  maxPermissionCeiling?: RemotePermissionMode;
}

export interface HostDoctorCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "error";
  detail: string;
  remediation?: string | null;
}

export interface HostDoctorReport {
  hostId: HostId;
  checkedAtMs: number;
  capabilities: HostCapabilities;
  checks: HostDoctorCheck[];
  systemdUnitSnippet?: string | null;
}

export interface CloudHostStatusEvent {
  hostId: HostId;
  connectionState: HostConnectionState;
  lastError?: string | null;
  lastConnectedAtMs?: number | null;
  capabilities?: HostCapabilities | null;
}

// ---------------------------------------------------------------------------
// Remote Agent Configuration (status / preview / apply / redetect / login)
// ---------------------------------------------------------------------------

export interface RemoteAgentModel {
  id: string;
  name: string;
  description?: string | null;
  thoughtLevels: string[];
  defaultEffort?: string | null;
}

export interface RedactedProviderSummary {
  configured: boolean;
  profileName?: string | null;
  baseUrl?: string | null;
  keyTail?: string | null;
  route?: "residential" | "direct" | null;
}

export interface AgentConfigStatus {
  hostId: HostId;
  systemUser: string;
  scope: AgentConfigScope;
  projectId?: ProjectId | null;
  agent: RemoteAgentId;
  readiness: AgentReadiness;
  version?: string | null;
  binPath?: string | null;
  servicePath?: string | null;
  loginSummary?: string | null;
  availableModels: RemoteAgentModel[];
  selectedModel?: string | null;
  selectedEffort?: string | null;
  permissionMode: RemotePermissionMode;
  commitGenModel?: string | null;
  commitGenEffort?: string | null;
  managedProvider?: RedactedProviderSummary | null;
  backgroundWorkflowAllowed: boolean;
  commitGenAllowed: boolean;
  guardRequired: boolean;
  guardReachable?: boolean | null;
  guardGateOpen?: boolean | null;
  configRevision: string;
  externallyModified?: boolean;
  message?: string | null;
}

export interface AgentConfigDiffLine {
  op: "+" | "-" | "~";
  field: string;
  before?: string | null;
  after?: string | null;
}

export interface AgentConfigApplyRequest {
  hostId: HostId;
  scope: AgentConfigScope;
  projectId?: ProjectId | null;
  agent: RemoteAgentId;
  expectedRevision: string;
  binPath?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode?: RemotePermissionMode;
  commitGenModel?: string | null;
  commitGenEffort?: string | null;
  /** Write-only secret; never echoed back in status, logs, drafts, or events. */
  apiKey?: string | null;
  removeApiKey?: boolean;
  managedProvider?: {
    baseUrl?: string | null;
    model?: string | null;
    route?: "residential" | "direct" | null;
    apiKey?: string | null;
    removeApiKey?: boolean;
  } | null;
}

export interface AgentConfigPreview {
  hostId: HostId;
  agent: RemoteAgentId;
  targetDescription: string;
  changes: AgentConfigDiffLine[];
  warnings: string[];
  requiresReauth: boolean;
  appliesToNewSessionsOnly: boolean;
}

export interface AgentLoginStartResult {
  hostId: HostId;
  agent: RemoteAgentId;
  mode: "deviceCode" | "interactiveTerminal" | "manualRemote";
  verificationUrl?: string | null;
  userCode?: string | null;
  commandHint?: string | null;
  expiresAtMs?: number | null;
  message: string;
}

// ---------------------------------------------------------------------------
// Remote Workspaces & Repo Mappings
// ---------------------------------------------------------------------------

export interface WorkspaceRepoMapping {
  repoId: RepoId;
  name: string;
  relPath: string;
  localAbsPath?: string | null;
  remoteAbsPath: string;
  taskAbsPath?: string | null;
  isGit: boolean;
  localBranch?: string | null;
  remoteTaskBranch?: string | null;
  gitRemoteName?: string | null;
  gitRemoteUrl?: string | null;
  pushTargetRemote?: string | null;
  baselineCommit?: string | null;
  baselineSnapshotId?: SnapshotId | null;
  localChangedCount: number;
  remoteChangedCount: number;
  conflictCount: number;
  syncState: "synced" | "diverged" | "conflict" | "remoteOnly" | "uninitialized";
}

export interface WorkspaceCopy {
  workspaceCopyId: WorkspaceCopyId;
  projectId: ProjectId;
  projectName: string;
  taskTitle: string;
  hostId: HostId;
  hostLabel: string;
  entryMode: WorkspaceEntryMode;
  kind: WorkspaceKind;
  isGit: boolean;
  localRootPath?: string | null;
  remoteProjectRoot: string;
  remoteTaskPath: string;
  originLabel: string;
  originSnapshotId?: SnapshotId | null;
  originTimestampMs: number;
  repos: WorkspaceRepoMapping[];
  activeWriteRunId?: RunId | null;
  inputPinned: boolean;
  hasUnbroughtChanges: boolean;
  lastSyncedAtMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DiscoveredRemoteRepo {
  name: string;
  relPath: string;
  remoteAbsPath: string;
  isGit: boolean;
  currentBranch?: string | null;
  defaultBaseRef?: string | null;
  gitRemoteUrl?: string | null;
  dirtyFiles: number;
}

export interface WorkspaceCreateRequest {
  requestId: RequestId;
  hostId: HostId;
  entryMode: WorkspaceEntryMode;
  projectName: string;
  taskTitle: string;
  localRootPath?: string | null;
  remoteProjectRoot?: string | null;
  remoteTaskPath?: string | null;
  gitBaseRef?: string | null;
  selectedRepoRelPaths?: string[];
  selectedDraftPaths?: string[];
  includeUnpushedCommits?: boolean;
  fileOnlyFallback?: boolean;
}

export interface WorkspaceMappingPatch {
  workspaceCopyId: WorkspaceCopyId;
  mappings: Array<{
    repoId: RepoId;
    localAbsPath?: string | null;
    remoteAbsPath: string;
    pushTargetRemote?: string | null;
  }>;
}

// ---------------------------------------------------------------------------
// On-Demand Bidirectional Sync, 3-Way Merge & Restore Points
// ---------------------------------------------------------------------------

export interface SyncDiffItem {
  itemId: string;
  repoId: RepoId;
  repoName: string;
  repoRelPath: string;
  relPath: string;
  oldPath?: string | null;
  kind: SyncDiffKind;
  isBinary: boolean;
  isDelete: boolean;
  localExists: boolean;
  remoteExists: boolean;
  baseExists: boolean;
  localSizeBytes?: number | null;
  remoteSizeBytes?: number | null;
  additions?: number | null;
  deletions?: number | null;
  recommendedAction: SyncResolutionAction;
  availableActions: SyncResolutionAction[];
  baseContent?: string | null;
  localContent?: string | null;
  remoteContent?: string | null;
  mergedPreview?: string | null;
  conflictMarkers?: string | null;
  warning?: string | null;
}

export interface GitBundlePlan {
  repoId: RepoId;
  repoName: string;
  unpushedCommitCount: number;
  commitRange: string;
  estimatedBytes: number;
  lacksCommonHistory: boolean;
  fileOnlyFallbackAvailable: boolean;
}

export interface SyncDiffBreakdown {
  changedFiles: number;
  additions: number;
  deletions: number;
  commitCount?: number;
  label: string;
}

export interface SyncComparison {
  workspaceCopyId: WorkspaceCopyId;
  direction: SyncDirection;
  baselineSnapshotId?: SnapshotId | null;
  baselineLabel?: string | null;
  hasCommonBaseline: boolean;
  comparedAtMs: number;
  localRevision: string;
  remoteRevision: string;
  items: SyncDiffItem[];
  taskDiff: SyncDiffBreakdown;
  commitDiff: SyncDiffBreakdown;
  pushDiff: SyncDiffBreakdown;
  bundlePlans: GitBundlePlan[];
  excludedCount: number;
  excludedCategories: string[];
  excludedWarnings: string[];
  activeWriteBlocked: boolean;
  warnings: string[];
}

export interface SyncItemSelection {
  itemId: string;
  action: SyncResolutionAction;
  mergedText?: string | null;
}

export interface SyncPreviewRequest {
  workspaceCopyId: WorkspaceCopyId;
  direction: SyncDirection;
  selections: SyncItemSelection[];
  importMode?: "newWorktree" | "applyFiles";
}

export interface SyncPreviewResult {
  workspaceCopyId: WorkspaceCopyId;
  direction: SyncDirection;
  writePaths: string[];
  deletePaths: string[];
  saveCopyPaths: string[];
  unresolvedConflicts: string[];
  estimatedBytes: number;
  willCreateRestorePoint: boolean;
  warnings: string[];
}

export interface SyncApplyRequest {
  requestId: RequestId;
  workspaceCopyId: WorkspaceCopyId;
  direction: SyncDirection;
  expectedLocalRevision: string;
  expectedRemoteRevision: string;
  importMode?: "newWorktree" | "applyFiles";
  selections: SyncItemSelection[];
  includeBundleRepoIds?: RepoId[];
  allowUnpushedBundle?: boolean;
}

export interface SyncResolveConflictRequest {
  workspaceCopyId: WorkspaceCopyId;
  itemId: string;
  direction?: SyncDirection;
  expectedLocalRevision: string;
  expectedRemoteRevision: string;
  resolution:
    | { kind: "keepLocal" }
    | { kind: "keepRemote" }
    | { kind: "saveCopy" }
    | { kind: "mergedText"; text: string };
}

export interface SyncRestorePoint {
  restorePointId: RestorePointId;
  workspaceCopyId: WorkspaceCopyId;
  side: "local" | "remote";
  createdAtMs: number;
  label: string;
  fileCount: number;
  batchStatus: "completed" | "interrupted" | "restored";
  paths: string[];
}

export interface RequestReceipt {
  requestId: RequestId;
  status: RequestReceiptStatus;
  action: string;
  updatedAtMs: number;
  detail?: string | null;
}

export interface SyncApplyResult {
  receipt: RequestReceipt;
  restorePoint?: SyncRestorePoint | null;
  appliedPaths: string[];
  deletedPaths: string[];
  skippedPaths: string[];
  newWorktreePath?: string | null;
  newBaselineSnapshotId?: SnapshotId | null;
  staleDetected?: boolean;
  warnings: string[];
}

export interface SyncOpenWorktreeRequest {
  requestId: RequestId;
  workspaceCopyId: WorkspaceCopyId;
  repoIds: RepoId[];
  worktreeName: string;
}

export interface SyncOpenWorktreeResult {
  receipt: RequestReceipt;
  localWorktreePath: string;
  importedCommitByRepo: Record<RepoId, string>;
  alreadyImportedRepos: RepoId[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Workflow Graph IR, Templates, Pre-Flight Validation & Versions
// ---------------------------------------------------------------------------

export interface WorkflowPosition {
  x: number;
  y: number;
}

export interface WorkflowTriggerConfig {
  mode: "manual" | "once" | "daily" | "weekly" | "monthly" | "cron";
  atMs?: number | null;
  time?: string | null;
  weekdays?: number[];
  dayOfMonth?: number | null;
  cronExpr?: string | null;
  timezone: string;
  misfirePolicy: MisfirePolicy;
  misfireWindowMinutes: number;
  overlapPolicy: OverlapPolicy;
}

export interface TriggerNodeConfig {
  kind: "trigger";
  trigger: WorkflowTriggerConfig;
}

export interface WorkspaceNodeConfig {
  kind: "workspace";
  sourceMode: "gitBranch" | "gitCommit" | "uploadedSnapshot" | "remoteDir";
  baseBranch?: string | null;
  pinnedCommit?: string | null;
  snapshotId?: SnapshotId | null;
  branchPrefix: string;
  repoIds: RepoId[];
  createIsolatedWorktree: boolean;
}

export interface AgentNodeConfig {
  kind: "agent";
  agent: RemoteAgentId | HarnessId;
  prompt: string;
  model?: string | null;
  effort?: string | null;
  permissionMode: RemotePermissionMode;
  timeoutMinutes: number;
  waitForSubagents: boolean;
  /** Target repo or isolated copy id for parallel write conflict checking. */
  writeRepoIds?: RepoId[];
  isolatedCopyKey?: string | null;
}

export interface TestNodeConfig {
  kind: "test";
  automationId?: string | null;
  scriptName: string;
  command: string;
  scriptDigest?: string | null;
  trusted: boolean;
  params?: Record<string, string>;
  timeoutMinutes: number;
  retries: number;
  writeRepoIds?: RepoId[];
  isolatedCopyKey?: string | null;
}

export interface ReviewNodeConfig {
  kind: "review";
  reviewer: "human" | "agent";
  agent?: RemoteAgentId | null;
  instructions: string;
  passFeedbackOnRework: boolean;
  maxRework: number;
  onReworkExhausted: "preserveAndStop" | "awaitApproval";
}

export interface ParallelNodeConfig {
  kind: "parallel";
  branchLabels: string[];
  onSiblingFailure: "cancelOthers" | "letFinish";
}

export interface JoinNodeConfig {
  kind: "join";
  waitMode: "allRequired";
  mergeStrategy: "readOnly" | "distinctRepos" | "mergeAndRetest";
}

export interface ChangeCheckNodeConfig {
  kind: "changeCheck";
  skipPublishOnNoChanges: boolean;
  scanSecrets: boolean;
  allowedPathGlobs: string[];
  blockedPathGlobs: string[];
}

export interface CommitNodeConfig {
  kind: "commit";
  generateMessage: boolean;
  commitAgent: RemoteAgentId | "auto";
  commitLanguage: "auto" | "zh" | "en" | "custom";
  commitCustomLanguage?: string | null;
  commitInstructions?: string | null;
  perRepo: boolean;
  freezeTestedTree: boolean;
}

export interface PushNodeConfig {
  kind: "push";
  publishMode: PublishMode;
  branchPrefix: string;
  createNewBranchOnly: true;
  repoIds: RepoId[];
  trustedRemoteUrls: Record<RepoId, string>;
  requireTestedTreeMatch: boolean;
  allowLocalDraftPublish: boolean;
}

export interface SaveSnapshotNodeConfig {
  kind: "saveSnapshot";
  labelTemplate: string;
  retainPreviousSnapshot: boolean;
}

export interface ReportNodeConfig {
  kind: "report";
  includeSessionLink: boolean;
  includeDiffSummary: boolean;
  preserveCopyWhenUnbrought: boolean;
}

export type WorkflowNodeConfig =
  | TriggerNodeConfig
  | WorkspaceNodeConfig
  | AgentNodeConfig
  | TestNodeConfig
  | ReviewNodeConfig
  | ParallelNodeConfig
  | JoinNodeConfig
  | ChangeCheckNodeConfig
  | CommitNodeConfig
  | PushNodeConfig
  | SaveSnapshotNodeConfig
  | ReportNodeConfig;

export interface WorkflowNode {
  id: NodeId;
  kind: WorkflowNodeKind;
  title: string;
  position: WorkflowPosition;
  manualPosition?: boolean;
  config: WorkflowNodeConfig;
}

export interface WorkflowEdge {
  id: EdgeId;
  from: NodeId;
  to: NodeId;
  condition: WorkflowEdgeCondition;
  label?: string | null;
  /** Required for backward rework loops (default 2, >= 0). */
  maxRework?: number | null;
}

export interface PublishAuthScope {
  publishMode: PublishMode;
  allowedRepoIds: RepoId[];
  trustedRemoteUrls: Record<RepoId, string>;
  baseBranches: Record<RepoId, string>;
  branchPrefix: string;
  allowedPathGlobs: string[];
  blockedPathGlobs: string[];
  testScriptDigest?: string | null;
  maxDurationMinutes: number;
  maxAgentTurns: number;
  authorizedSnapshotId?: SnapshotId | null;
  acknowledgedSingleUserRisk?: boolean;
}

export interface WorkflowDraft {
  workflowId: WorkflowId;
  name: string;
  description: string;
  hostId: HostId;
  projectId?: ProjectId | null;
  workspaceCopyId?: WorkspaceCopyId | null;
  templateId?: WorkflowTemplateId | null;
  noGitMode: boolean;
  trigger: WorkflowTriggerConfig;
  publishMode: PublishMode;
  publishScope: PublishAuthScope;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  draftRevision: number;
  publishedVersionId?: WorkflowVersionId | null;
  updatedAtMs: number;
}

export interface WorkflowVersion {
  versionId: WorkflowVersionId;
  workflowId: WorkflowId;
  versionNumber: number;
  publishedAtMs: number;
  enabled: boolean;
  nextFireAtMs?: number | null;
  inputReady: boolean;
  inputSnapshotId?: SnapshotId | null;
  draftSnapshot: WorkflowDraft;
}

export interface WorkflowRecord {
  workflowId: WorkflowId;
  draft: WorkflowDraft;
  published?: WorkflowVersion | null;
  lastRun?: RunSummary | null;
}

export interface PreflightQuickFix {
  label: string;
  action:
    | "insertCommitBeforePush"
    | "insertTestBeforePush"
    | "setBoundedRework"
    | "switchToCommitAwaitReview"
    | "replaceAntigravityWithCodex"
    | "isolateParallelRepos"
    | "focusNode"
    | "openHostPolicy";
  nodeId?: NodeId | null;
  edgeId?: EdgeId | null;
}

export interface PreflightDiagnostic {
  id: string;
  severity: "error" | "warning";
  code: string;
  nodeId?: NodeId | null;
  edgeId?: EdgeId | null;
  message: string;
  quickFix?: PreflightQuickFix | null;
}

export interface WorkflowValidationResult {
  valid: boolean;
  canPublish: boolean;
  canAutoPush: boolean;
  diagnostics: PreflightDiagnostic[];
  summarySegments: WorkflowSummarySegment[];
}

export interface WorkflowSummarySegment {
  id: string;
  text: string;
  nodeId?: NodeId | null;
  tone?: "default" | "accent" | "warn";
}

// ---------------------------------------------------------------------------
// Runs, Step Attempts, Run Reports & Approvals
// ---------------------------------------------------------------------------

export interface StepAttemptRecord {
  stepId: StepId;
  nodeId: NodeId;
  nodeTitle: string;
  nodeKind: WorkflowNodeKind;
  attempt: number;
  status: StepAttemptStatus;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  exitCode?: number | null;
  summary?: string | null;
  logTail?: string | null;
  approvalId?: ApprovalId | null;
}

export interface RepoRunOutcome {
  repoId: RepoId;
  repoName: string;
  relPath: string;
  baselineCommit?: string | null;
  testedTreeOid?: string | null;
  commitHash?: string | null;
  commitMessage?: string | null;
  targetBranch?: string | null;
  changedFiles: number;
  pushStatus:
    | "notRequested"
    | "skippedNoChanges"
    | "awaitingReview"
    | "pushed"
    | "failed"
    | "branchAlreadyExists"
    | "pendingVerification";
  error?: string | null;
  retryable: boolean;
}

export interface RunSummary {
  runId: RunId;
  workflowId: WorkflowId;
  workflowVersionId: WorkflowVersionId;
  workflowName: string;
  hostId: HostId;
  hostLabel: string;
  workspaceCopyId?: WorkspaceCopyId | null;
  status: RunStatus;
  triggerKind: "manual" | "scheduled" | "dryRun";
  startedAtMs: number;
  endedAtMs?: number | null;
  pendingApprovalCount: number;
  summary: string;
}

export interface RunReport extends RunSummary {
  durationMs?: number | null;
  startSnapshotId?: SnapshotId | null;
  endSnapshotId?: SnapshotId | null;
  sessionId?: string | null;
  repos: RepoRunOutcome[];
  stepAttempts: StepAttemptRecord[];
  pendingApprovalIds: ApprovalId[];
  unfinishedStepIds: StepId[];
  cleanupBlockedReason?: string | null;
  receipt?: RequestReceipt | null;
}

export interface ApprovalStalenessToken {
  requestId: RequestId;
  runId: RunId;
  stepId: StepId;
  target: string;
  contentVersion: string;
}

export interface ApprovalRequest {
  approvalId: ApprovalId;
  hostId: HostId;
  hostLabel: string;
  workflowId?: WorkflowId | null;
  workflowName?: string | null;
  runId: RunId;
  stepId: StepId;
  stepTitle: string;
  repoNames: string[];
  category: ApprovalCategory;
  status: ApprovalStatus;
  summary: string;
  rawRequest: string;
  impact: string;
  dedupCount: number;
  createdAtMs: number;
  expiresAtMs?: number | null;
  staleness: ApprovalStalenessToken;
  workspaceDrifted: boolean;
  resolvedAtMs?: number | null;
  allowedActions: Array<"approveOnce" | "deny" | "submitParams" | "reauth">;
  paramSchema?: Array<{ key: string; label: string; required?: boolean; placeholder?: string }>;
}

export interface ApprovalResponseRequest {
  requestId: RequestId;
  approvalId: ApprovalId;
  decision: "approveOnce" | "deny" | "submitParams" | "reauth";
  expectedStaleness: ApprovalStalenessToken;
  params?: Record<string, string>;
  note?: string;
}

export interface ApprovalResponseResult {
  receipt: RequestReceipt;
  approval: ApprovalRequest;
  rejectedReason?: "stale" | "expired" | "duplicate" | null;
}

export interface RunWorkflowRequest {
  requestId: RequestId;
  workflowId: WorkflowId;
  dryRun?: boolean;
}

export interface RetryPartialPushRequest {
  requestId: RequestId;
  runId: RunId;
  repoIds: RepoId[];
}

// ---------------------------------------------------------------------------
// Sequenced Host Events (incremental catch-up across disconnects)
// ---------------------------------------------------------------------------

export type CloudEventPayload =
  | { kind: "hostStatus"; status: CloudHostStatusEvent }
  | { kind: "workspaceUpdated"; workspace: WorkspaceCopy }
  | { kind: "workflowUpdated"; workflow: WorkflowRecord }
  | { kind: "runUpdated"; run: RunSummary }
  | { kind: "stepUpdated"; runId: RunId; step: StepAttemptRecord }
  | { kind: "approvalCreated"; approval: ApprovalRequest }
  | { kind: "approvalUpdated"; approval: ApprovalRequest }
  | { kind: "receiptUpdated"; receipt: RequestReceipt };

export interface SequencedCloudEvent {
  hostId: HostId;
  seq: number;
  timestampMs: number;
  payload: CloudEventPayload;
}

export interface PollEventsResult {
  hostId: HostId;
  lastSeq: number;
  events: SequencedCloudEvent[];
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// Unified Bridge Sub-surface for Cloud (all 37 Tauri commands + 2 events)
// ---------------------------------------------------------------------------

export interface CloudBridge {
  // Hosts
  cloudListHosts(): Promise<CloudHost[]>;
  cloudAddHost(input: CloudHostInput): Promise<CloudHost>;
  cloudUpdateHost(patch: CloudHostPatch): Promise<CloudHost>;
  cloudRemoveHost(hostId: HostId): Promise<void>;
  cloudConnectHost(hostId: HostId): Promise<CloudHost>;
  cloudDisconnectHost(hostId: HostId): Promise<CloudHost>;
  cloudDoctorHost(hostId: HostId): Promise<HostDoctorReport>;

  // Remote Agent Config
  cloudAgentConfigStatus(hostId: HostId, scope?: AgentConfigScope, projectId?: ProjectId | null): Promise<AgentConfigStatus[]>;
  cloudAgentConfigPreview(request: AgentConfigApplyRequest): Promise<AgentConfigPreview>;
  cloudAgentConfigApply(request: AgentConfigApplyRequest): Promise<AgentConfigStatus>;
  cloudAgentRedetect(hostId: HostId): Promise<AgentConfigStatus[]>;
  cloudAgentLoginStart(hostId: HostId, agent: RemoteAgentId): Promise<AgentLoginStartResult>;

  // Workspaces
  cloudListWorkspaces(hostId?: HostId | null): Promise<WorkspaceCopy[]>;
  cloudGetWorkspace(workspaceCopyId: WorkspaceCopyId): Promise<WorkspaceCopy | null>;
  cloudCreateWorkspace(request: WorkspaceCreateRequest): Promise<{ workspace: WorkspaceCopy; receipt: RequestReceipt }>;
  cloudUpdateWorkspaceMappings(patch: WorkspaceMappingPatch): Promise<WorkspaceCopy>;
  cloudDeleteWorkspace(workspaceCopyId: WorkspaceCopyId, force?: boolean): Promise<void>;
  cloudDiscoverRemoteRepos(hostId: HostId, remotePath: string, maxDepth?: number): Promise<DiscoveredRemoteRepo[]>;

  // On-Demand Sync (Git + No-Git)
  cloudSyncCompare(workspaceCopyId: WorkspaceCopyId, direction: SyncDirection): Promise<SyncComparison>;
  cloudSyncPreview(request: SyncPreviewRequest): Promise<SyncPreviewResult>;
  cloudSyncApply(request: SyncApplyRequest): Promise<SyncApplyResult>;
  cloudSyncResolveConflict(request: SyncResolveConflictRequest): Promise<SyncDiffItem>;
  cloudSyncListRestorePoints(workspaceCopyId: WorkspaceCopyId): Promise<SyncRestorePoint[]>;
  cloudSyncRestorePoint(requestId: RequestId, workspaceCopyId: WorkspaceCopyId, restorePointId: RestorePointId): Promise<SyncApplyResult>;
  cloudSyncOpenInLocalWorktree(request: SyncOpenWorktreeRequest): Promise<SyncOpenWorktreeResult>;

  // Workflows
  cloudListWorkflows(hostId?: HostId | null): Promise<WorkflowRecord[]>;
  cloudGetWorkflow(workflowId: WorkflowId): Promise<WorkflowRecord | null>;
  cloudCreateWorkflowFromTemplate(args: {
    templateId: WorkflowTemplateId;
    hostId: HostId;
    projectId?: ProjectId | null;
    workspaceCopyId?: WorkspaceCopyId | null;
    noGitMode?: boolean;
    name?: string;
  }): Promise<WorkflowRecord>;
  cloudSaveWorkflowDraft(draft: WorkflowDraft): Promise<WorkflowRecord>;
  cloudValidateWorkflow(draft: WorkflowDraft): Promise<WorkflowValidationResult>;
  cloudPublishWorkflow(workflowId: WorkflowId, draftRevision: number): Promise<WorkflowRecord>;
  cloudToggleWorkflowEnabled(workflowId: WorkflowId, enabled: boolean): Promise<WorkflowRecord>;
  cloudDeleteWorkflow(workflowId: WorkflowId): Promise<void>;

  // Runs & Receipts
  cloudRunWorkflow(request: RunWorkflowRequest): Promise<{ run: RunSummary; receipt: RequestReceipt }>;
  cloudCancelRun(requestId: RequestId, runId: RunId): Promise<RequestReceipt>;
  cloudListRuns(filter?: { hostId?: HostId | null; workflowId?: WorkflowId | null }): Promise<RunSummary[]>;
  cloudGetRunReport(runId: RunId): Promise<RunReport | null>;
  cloudRetryPartialPush(request: RetryPartialPushRequest): Promise<{ report: RunReport; receipt: RequestReceipt }>;
  cloudReconcileRequest(hostId: HostId, requestId: RequestId): Promise<RequestReceipt>;

  // Approvals & Sequenced Event Catch-up
  cloudListApprovals(filter?: { hostId?: HostId | null; status?: ApprovalStatus | null }): Promise<ApprovalRequest[]>;
  cloudRespondApproval(request: ApprovalResponseRequest): Promise<ApprovalResponseResult>;
  cloudPollEvents(hostId: HostId, sinceSeq: number, limit?: number): Promise<PollEventsResult>;

  // Subscriptions
  onCloudHostStatus?(handler: (event: CloudHostStatusEvent) => void): Promise<() => void>;
  onCloudEvent?(handler: (event: SequencedCloudEvent) => void): Promise<() => void>;
}
