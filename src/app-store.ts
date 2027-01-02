import type { SessionSearchHit } from "./search/session-search";
import { hydrateQueueImages, loadQueueImages, missingQueueImage, queueImages, saveQueueImages } from "./chat/queue-images";
import { isEditingQueuedItem, reconcileQueueEdits } from "./chat/queue-edits";
import { discardDiffDraft, tabDiffDrafts } from "./git/diff-drafts";
import { isSessionSchedule, scheduleAttachmentIssue, schedulePermissionsMatch, validPlan, type ScheduledMessage, type ScheduleRuntime } from "./schedule";
import type { MessageTarget } from "./search/message-target";
import { setDirectToolStatus, restoreExternal } from "./chat/external-subagents";
import { completedTask, loadCompleted, saveCompleted, type CompletedTask } from "./completed-tasks";
import { bindNativeSession, forgetSession, observeWorker, routerPath, updateJob, type Reference } from "./router/ledger";
import { acpRouterConfigKeys } from "./router/effort";
import { failure, groupOf, readTasks, snapshot, startTask, TASK_STORAGE, trackTask, type TaskInfo } from "./tasks";
import { codexIds, codexMode, codexOptions, linkCodex, mergeCodex, unlinkCodex } from "./codex";
import { kimiIds, linkKimi, mergeKimi, unlinkKimi } from "./kimi";
import { create } from "zustand";
import { bridge } from "./bridge";
import type {
  ExtensionsSnapshot,
  FileMeta,
  GuardStatus,
  HarnessChangelog,
  HarnessCatalogResponse,
  HarnessStatus,
  HarnessUpdateCheck,
  HarnessUpdateResult,
  ImagePayload,
  PluginInfo,
  PluginRequest,
  InitResponse,
  PermissionDecision,
  QuestionResponse,
  ProviderProfileInput,
  ProviderResult,
  ProviderState,
  SessionEventPayload,
  SessionSummary,
  UiMode,
  WorktreeCreateArgs,
  WorkspaceFileContent,
  WorkspaceTreeCapture,
  WorktreeCreateResult,
} from "./bridge/types";
import { stageFile } from "./ui/file-preload";
import { isBusyTab } from "./ui/sidebar-entries";
import {
  clearRightTabDraftTracking,
  confirmDiscardFileDrafts,
  discardDraftsForRightTab,
  getDirtyPathsForRightTab,
} from "./ui/file-draft-registry";
import {
  alignedQueueIds,
  appendQueuedPrompt,
  appendCodeRefSegment,
  appendQuoteSegment,
  attachmentsToUserImages,
  editQueuedPrompt,
  formatQueuedAttachmentSummary,
  hasDraftSegmentsContent,
  imagesToAttachments,
  inlineQuotePreview,
  normalizeAttachments,
  normalizeQuotedText,
  parseMarkdownQuotesToSegments,
  prepareDraftForQueue,
  reindexAttachments,
  removeAttachmentWithReindex,
  removeQueuedPromptAt,
  resolveComposerPermissionMode,
  resolveQueuedItemAttachments,
  resolveQueuedItemIndex,
  segmentsStructurallyEqual,
  segmentsToPlainText,
  serializeDraftForSend,
  serializeQueuedPrompt,
  stripBtwPrefixFromSegments,
  syncMentionLabels,
  takeQueuedPromptAt,
  textToSegments,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
} from "./chat/composer-model";
import {
  collectPromptHistory,
  preserveDisplacedDraftOnRecall,
  type ComposerDraftSnapshot,
  type ComposerHistoryState,
  type SideChatDraftSnapshot,
  type SideChatHistoryState,
} from "./chat/input-history";
import {
  mainComposerUndoRegistry,
  mergeHydratedAttachments,
  rememberHydratedAttachments,
  sideChatUndoKey,
  sideChatUndoRegistry,
} from "./chat/composer-undo";
import { collectUsage, recordUsage, type UsageBucket } from "./usage";
import { createChatState, isInterruptedUserText, parseRateLimitEvent, reduceChat } from "./chat/reducer";
import {
  buildAntigravityOptions,
  buildDiscoveredAcpOptions,
  clampThoughtLevel,
  findAcpConfigOption,
  findModelSupportsFast,
  findModelThoughtLevels,
  isAcpThoughtConfigId,
  mergeCatalogAcpOptions,
  orderAcpInitialConfig,
  resolveAcpFastState,
  resolveEffectiveAcpOptions,
  resolveAcpThoughtChoices,
  sortThoughtLevels,
} from "./chat/acp-thought";
import { recordFinishedTask, removeShellTask } from "./chat/shell-tasks";
import type { ChatState, Item, LocalAction, HarnessQuota, UserImage } from "./chat/types";
import { extractLatestUsageTurnReply, harnessUsageToInfoGroups, harnessUsageToWindows, parseAcpUsageMarkdown } from "./chat/acp-usage";
import {
  clearMainDraft,
  clearSideChatDraft,
  createDebouncedSaver,
  draftSessionKey,
  draftWelcomeKey,
  filterRestorableFileTabs,
  flushPendingPersistence,
  listSideChatDraftsForSession,
  loadDraftStore,
  loadMainDraft,
  loadSessionWorkspace,
  loadWorkspaceState,
  migrateMainDraft,
  rehydratePersistedAttachments,
  saveMainDraft,
  saveSideChatDraft,
  saveWorkspaceState,
  sideChatDraftKey,
  type PersistedOpenFileTab,
  type PersistedSessionRef,
} from "./persistence";
import { msg } from "./locale";
import { pluginController, pluginMessage } from "./plugins";
import { ACP_TURBO_MODE, BUILTINS, HARNESSES, hasCapability, isHarnessId, isPluginId, nativeSessionId, registerPlugins, sessionKeyFor, harnessLabel, isAcp, isExternalAcp, removesLocally, supportsCompact, supportsUsage, type HarnessId } from "./harness";
import {
  hasExistingHelmPreferences,
  getHarnessCatalogEntry,
  harnessCatalogCwd,
  isWorkspaceCatalogHarness,
  loadDismissedUpdates,
  loadInitModelCache,
  loadAcpDefaults,
  loadAcpModelThoughts,
  loadHarnessCatalog,
  loadRecentHarness,
  savedRecentHarness,
  loadHarnessUsage,
  loadRecentModelPrefs,
  loadRecentProjects,
  loadSettings,
  loadWorkspaceMeta,
  saveDismissedUpdates,
  saveInitModelCache,
  saveAcpDefaults,
  saveAcpModelThoughts,
  saveHarnessCatalog,
  saveRecentHarness,
  saveHarnessUsage,
  saveRecentModelPrefs,
  saveRecentProjects,
  saveSettings,
  saveWorkspaceMeta,
  withHarnessCatalogEntry,
  type CachedModelInit,
  type AcpDefaults,
  type AcpModelThoughts,
  type DismissedUpdates,
  type HarnessCatalog,
  type HarnessCatalogEntry,
  type RecentModelPref,
  type CommitHarness,
  type Settings,
  type SettingsSection,
  type SidebarSort,
  type SidebarTab,
  type SidebarNavStyle,
  type SidebarView,
  type WorktreeSpace,
  type WorkspaceMeta,
} from "./settings";
import {
  claudeModelCacheKey,
  isUntouchedNewChat,
  providerConfigFingerprint,
  providerSourceKey,
  modelSupportsFastMode,
  resolveCatalogModels,
  resolveNewChatModelAndEffort,
  activeProviderProfile,
} from "./provider/model-catalog";
import { createAbortError, isAbortError } from "./abort-error";
import { disposeCommitGen } from "./git/commit-gen";
import { normalizeGeneratedCommitMessage, resolveCommitGenModel, resolveCommitRuntime } from "./git/commit-message";
import type { CloudNavigationTarget, RemoteSessionMeta } from "./cloud/types";
export { resolveCommitRuntime };
import { resolveSessionKey, useReviewStore } from "./review/store";
import {
  ARCHIVED_CARD_ID,
  buildEntries,
  collectSidebarProjects,
  computeCurrentProjectOrder,
  mergeMissingOrder,
  reorderManualList,
  resolveTopLevelProjectCwd,
} from "./sidebar-order";
import {
  isExternalFilePath,
  isVirtualDependencyPath,
  resolveWorkspaceFileRef,
} from "./ui/file-path-resolver";

export { isAbortError };

const DEFAULT_PATH_NAME = "未选择文件夹";
export const WELCOME_TAB_ID = "__welcome__";
const BTW_PREFIX = "btw:";
const COMMIT_GEN_PREFIX = "btw:commit-gen:";
// The CLI retries on its own (up to 10 times, with backoff) when the provider accepts a request
// but never answers. A quiet wait is therefore normal; this is the ceiling for those retries.
const DEFAULT_COMMIT_GEN_TIMEOUT_MS = 150_000;

function normalizeCliVersion(version?: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/)?.[0] ?? trimmed;
}

export interface GenerateCommitMessageParams {
  settings?: Pick<Settings, "commitHarness" | "commitModel" | "commitEffort">;
  cwd: string;
  prompt: string;
  model?: string | null;
  tabId?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called with the CLI's retry count each time it re-sends the request. */
  onRetry?: (attempt: number) => void;
}

export interface TabState {
  id: string;
  harness: HarnessId;
  acpConfig: Record<string, string>;
  acpSkipPermissions?: boolean;
  cwd: string;
  remote?: RemoteSessionMeta;
  projectName: string;
  title: string | null;
  mode: UiMode;
  model: string | null;
  effort: string | null;
  fastMode?: boolean;
  modelTouched?: boolean;
  effortTouched?: boolean;
  fastModeTouched?: boolean;
  queueHold?: "restored" | "uncertain";
  queuedPrompts: string[];
  injectedPrompts: string[];
  injectedIds?: string[];
  injectedImages?: UserImage[][];
  injectedAttachments?: AttachmentItem[][];
  startingPrompt: string | null;
  sending?: "waiting" | "reconnecting";
  /** True while loading/restoring an existing session or reconnecting an idle session without a prompt turn. */
  restoring?: boolean;
  live: boolean;
  lastActiveAt: number;
  /** Timestamp of creation or last real conversation activity (not changed by clicking/selecting the tab). */
  updatedAt?: number;
  draft: string;
  segments: DraftSegment[];
  attachments: AttachmentItem[];
  images: UserImage[];
  composerHistory?: ComposerHistoryState | null;
  composerFocusSeq?: number;
  unread: boolean;
  lastError: boolean;
  authStale?: boolean;
  lastQuotaOrAuthError?: boolean;
  task?: TaskInfo;
  chat: ChatState;
}

export interface SideChatQuote {
  id: string;
  text: string;
}

export interface SideChatSendOptions {
  displayText?: string;
  images?: ImagePayload[];
  localImages?: UserImage[];
  attachments?: AttachmentItem[];
  segments?: DraftSegment[];
  restoreMainComposer?: {
    draft: string;
    segments: DraftSegment[];
    attachments: AttachmentItem[];
    images: UserImage[];
    composerHistory: ComposerHistoryState | null;
  };
  /** Internal: sending a message dequeued from the side chat's own queue. */
  fromQueue?: {
    prompt: string;
    images: UserImage[];
    attachments: AttachmentItem[];
    restoreOnFailure?: boolean;
  };
}

export interface SideChatThread {
  id: string;
  title: string;
  live: boolean;
  draft: string;
  quotes?: SideChatQuote[];
  attachments?: AttachmentItem[];
  queueHold?: "restored" | "uncertain";
  queuedPrompts?: string[];
  queuedIds?: string[];
  queuedImages?: UserImage[][];
  queuedAttachments?: AttachmentItem[][];
  injectedPrompts?: string[];
  injectedIds?: string[];
  injectedImages?: UserImage[][];
  injectedAttachments?: AttachmentItem[][];
  sideChatHistory?: SideChatHistoryState | null;
  focusSeq?: number;
  chat: ChatState;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  mode?: UiMode;
  acpConfig?: Record<string, string>;
  acpSkipPermissions?: boolean;
  switchingPermission?: boolean;
  appliedModel?: string | null;
  acpSessionId?: string;
  startToken?: number;
  deniedToolIds?: string[];
  acpReady?: boolean;
  acpWaitingPrompt?: boolean;
  authStale?: boolean;
}

export interface SideChatPanelState {
  open: boolean;
  fullscreen: boolean;
  activeId: string;
  threads: SideChatThread[];
}

export type LauncherKind = "side_chat" | "review" | "files" | "terminal" | "subagents";
export type RightWorkbenchTabKind = LauncherKind | "launcher" | "tasks";

export interface RightWorkbenchTab {
  id: string;
  kind: RightWorkbenchTabKind;
  title: string;
  threadId?: string;
  subagentId?: string | null;
  /** Selected background command, and the side chat that started it. */
  shellTask?: { id: string; threadId?: string };
  fileTabs?: PersistedOpenFileTab[];
  attachmentPreview?: string;
  fileRevealRequest?: FileRevealRequest | null;
}

export interface FileRevealRequest {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  fromTree?: boolean;
  fromHistory?: boolean;
  restoreScrollTop?: number;
  restoreSelectionStartLine?: number;
  restoreSelectionEndLine?: number;
  restoreSelectionText?: string;
  restoreSelectionStartOffset?: number;
  restoreSelectionEndOffset?: number;
  seq: number;
}

export interface FileNavLocation {
  rightTabId?: string;
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  scrollTop?: number;
  selectionStartLine?: number;
  selectionEndLine?: number;
  selectionText?: string;
  selectionStartOffset?: number;
  selectionEndOffset?: number;
}

export interface FileNavHistory {
  entries: FileNavLocation[];
  index: number;
}

export const MAX_FILE_NAV_HISTORY = 100;

export function sameFileNavLocation(a: FileNavLocation, b: FileNavLocation): boolean {
  return (
    a.path === b.path &&
    (a.line ?? null) === (b.line ?? null) &&
    a.column === b.column &&
    (a.endLine ?? null) === (b.endLine ?? null)
  );
}

export function pushFileNavLocation(
  history: FileNavHistory,
  loc: FileNavLocation,
  max = MAX_FILE_NAV_HISTORY,
): FileNavHistory {
  const base =
    history.index >= 0 && history.index < history.entries.length
      ? history.entries.slice(0, history.index + 1)
      : [];
  if (base.length > 0 && sameFileNavLocation(base[base.length - 1], loc)) {
    const prev = base[base.length - 1];
    base[base.length - 1] = {
      ...prev,
      ...(loc.rightTabId !== undefined ? { rightTabId: loc.rightTabId } : {}),
      ...(loc.scrollTop !== undefined ? { scrollTop: loc.scrollTop } : {}),
      ...(loc.selectionStartLine !== undefined ? { selectionStartLine: loc.selectionStartLine } : {}),
      ...(loc.selectionEndLine !== undefined ? { selectionEndLine: loc.selectionEndLine } : {}),
      ...(loc.selectionText !== undefined ? { selectionText: loc.selectionText } : {}),
      ...(loc.selectionStartOffset !== undefined ? { selectionStartOffset: loc.selectionStartOffset } : {}),
      ...(loc.selectionEndOffset !== undefined ? { selectionEndOffset: loc.selectionEndOffset } : {}),
    };
    return { entries: base, index: base.length - 1 };
  }
  const nextEntries = [...base, loc];
  const overflow = nextEntries.length - max;
  const trimmed = overflow > 0 ? nextEntries.slice(overflow) : nextEntries;
  return { entries: trimmed, index: trimmed.length - 1 };
}

export function updateCurrentFileNavLocation(
  history: FileNavHistory,
  patch: Partial<FileNavLocation>,
): FileNavHistory {
  if (history.index < 0 || history.index >= history.entries.length) return history;
  const nextEntries = history.entries.slice();
  nextEntries[history.index] = { ...nextEntries[history.index], ...patch };
  return { ...history, entries: nextEntries };
}

export function stepFileNavHistory(
  history: FileNavHistory,
  delta: -1 | 1,
): { history: FileNavHistory; target: FileNavLocation } | null {
  const nextIndex = history.index + delta;
  if (history.index < 0 || nextIndex < 0 || nextIndex >= history.entries.length) {
    return null;
  }
  return {
    history: { ...history, index: nextIndex },
    target: history.entries[nextIndex],
  };
}

const fileViewerSnapshots = new Map<string, () => Partial<FileNavLocation> | null>();

export function registerFileViewerSnapshot(
  rightTabId: string,
  getter: () => Partial<FileNavLocation> | null,
): () => void {
  fileViewerSnapshots.set(rightTabId, getter);
  return () => {
    if (fileViewerSnapshots.get(rightTabId) === getter) {
      fileViewerSnapshots.delete(rightTabId);
    }
  };
}

export interface ChatScrollSnapshot {
  chatAnchor?: { index: number; offset: number };
  scrollTop: number;
  atBottom: boolean;
}

const chatScrollSnapshots = new Map<string, () => ChatScrollSnapshot | null>();
const restoredChatScrolls = new Map<string, ChatScrollSnapshot>();

export function registerChatScrollSnapshot(
  tabId: string,
  getter: () => ChatScrollSnapshot | null,
): () => void {
  chatScrollSnapshots.set(tabId, getter);
  return () => {
    if (chatScrollSnapshots.get(tabId) === getter) {
      chatScrollSnapshots.delete(tabId);
    }
  };
}

export function seedRestoredChatScroll(tabId: string, state: ChatScrollSnapshot): void {
  restoredChatScrolls.set(tabId, state);
}

export function getRestoredChatScroll(tabId: string): ChatScrollSnapshot | undefined {
  return restoredChatScrolls.get(tabId);
}

function captureFileViewerSnapshot(
  rightPanel: RightPanelState | undefined,
  preferredRightTabId?: string,
): FileNavLocation | null {
  if (!rightPanel) return null;
  const candidateRt =
    (preferredRightTabId
      ? rightPanel.tabs.find((t) => t.kind === "files" && t.id === preferredRightTabId)
      : undefined) ??
    rightPanel.tabs.find((t) => t.kind === "files" && t.id === rightPanel.activeId);
  if (!candidateRt) return null;
  const live = fileViewerSnapshots.get(candidateRt.id)?.() ?? null;
  const fallbackReq = candidateRt.fileRevealRequest ?? null;
  const path = live?.path ?? fallbackReq?.path;
  if (!path) return null;
  return {
    rightTabId: candidateRt.id,
    path,
    ...(live?.line !== undefined
      ? { line: live.line }
      : fallbackReq?.line !== undefined
        ? { line: fallbackReq.line }
        : {}),
    ...(live?.endLine !== undefined
      ? { endLine: live.endLine }
      : fallbackReq?.endLine !== undefined
        ? { endLine: fallbackReq.endLine }
        : {}),
    ...(live?.scrollTop !== undefined ? { scrollTop: live.scrollTop } : {}),
    ...(live?.selectionStartLine !== undefined
      ? { selectionStartLine: live.selectionStartLine }
      : {}),
    ...(live?.selectionEndLine !== undefined
      ? { selectionEndLine: live.selectionEndLine }
      : {}),
    ...(live?.selectionText !== undefined ? { selectionText: live.selectionText } : {}),
    ...(live?.selectionStartOffset !== undefined ? { selectionStartOffset: live.selectionStartOffset } : {}),
    ...(live?.selectionEndOffset !== undefined ? { selectionEndOffset: live.selectionEndOffset } : {}),
  };
}

export type ReviewRevealSource = "turn" | "header" | "launcher";
export type ReviewScopeHint = "turn" | "session" | "all";

export interface ReviewRevealRequest {
  filePath?: string;
  editGroupId?: string;
  turnKey?: string;
  source?: ReviewRevealSource;
  scopeHint?: ReviewScopeHint;
  seq: number;
}

export interface ChatScrollRequest {
  search?: MessageTarget;
  tabId: string;
  anchorItemId?: string | null;
  turnIndex?: number | null;
  highlight?: boolean;
  seq: number;
}

export interface RightPanelState {
  open: boolean;
  fullscreen: boolean;
  fullscreenMainActive: boolean;
  activeId: string;
  tabs: RightWorkbenchTab[];
  reviewRevealRequest?: ReviewRevealRequest | null;
}

type ToastAction = { label: string; run: () => void };

export interface ToastNotice {
  action?: ToastAction;
  id: number;
  text: string;
  level: "info" | "warn" | "error";
}

export interface AppState {
  guard: GuardStatus | null;
  guardEnabled: boolean | null;
  detectingHarnesses: boolean;
  needsHarnessChoice: boolean;
  switchingGuard: boolean;
  localClaudeBin: string | null | undefined;
  guardReceivedAt: number;
  cliVersion: string | null;
  authLoggedIn: boolean | null;
  authMethod: string | null;
  sessions: SessionSummary[];
  sessionsLoaded: Partial<Record<HarnessId, boolean>>;
  harnessCatalog: HarnessCatalog;
  acpDefaults: AcpDefaults;
  acpModelThoughts: AcpModelThoughts;
  plugins: PluginInfo[];
  pluginsLoaded: boolean;
  managePlugins: (request?: PluginRequest) => Promise<void>;
  harnessStatuses: Partial<Record<HarnessId, HarnessStatus>>;
  harnessUsage: Partial<Record<HarnessId, HarnessQuota>>;
  harnessUpdates: Partial<Record<HarnessId, HarnessUpdateCheck>>;
  harnessUpdateChecking: boolean;
  harnessUpdating: Partial<Record<HarnessId, boolean>>;
  harnessUpdateProgress: Partial<Record<HarnessId, string>>;
  harnessUpdateResults: Partial<Record<HarnessId, HarnessUpdateResult>>;
  harnessChangelogs: Partial<
    Record<HarnessId, { loading: boolean; targetVersion: string | null; data?: HarnessChangelog }>
  >;
  dismissedUpdates: DismissedUpdates;
  tabs: Record<string, TabState>;
  welcomeTab: TabState;
  sideChats: Record<string, SideChatPanelState>;
  rightPanels: Record<string, RightPanelState>;
  fileNavHistories: Record<string, FileNavHistory>;
  activeTabId: string | null;
  lastInit: InitResponse | null;
  initModelCache: Record<string, CachedModelInit>;
  recentModelPrefs: Record<string, RecentModelPref>;
  extensions: (ExtensionsSnapshot & { cwd: string | null }) | null;
  settings: Settings;
  workspace: WorkspaceMeta;
  sidebarProject: string | null;
  setSidebarProject: (cwd: string | null) => void;
  recentProjects: string[];
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  provider: ProviderState | null;
  providerOpen: boolean;
  providerView: "restore" | null;
  worktreeDialog: { cwd: string } | null;
  worktreeRemoveTarget: WorktreeSpace | null;
  forkingTabs: Record<string, string>;
  recallingTabs: Record<string, string>;
  switchingModeTabs: Record<string, boolean>;
  chatScrollRequest: ChatScrollRequest | null;
  toast: ToastNotice | null;
  booted: boolean;
  completedTasks: Record<string, CompletedTask>;
  tasksOpen: boolean;
  taskTarget?: string;
  globalPage: 'tasks' | 'usage' | 'automations' | 'schedules' | 'cloud';
  automationTarget?: string;
  cloudTarget?: CloudNavigationTarget;
  showTasks: (target?:string) => void;
  showUsage: () => void;
  showSchedules: () => void;
  showAutomations: (target?: string) => void;
  showCloud: (target?: CloudNavigationTarget) => void;
  leaveTasks: () => void;
  setTaskDraft: (tabId:string, draft:string) => void;
  setTaskDraftImages: (tabId: string, images: UserImage[]) => void;
  addTaskDraftImages: (tabId: string, images: UserImage[]) => void;
  removeTaskDraftImage: (tabId: string, imageId: string) => void;
  addTaskImagePaths: (tabId: string, paths: string[]) => Promise<void>;
  ignoreTaskError: (tabId:string) => void;
  markTaskRead: (tabId: string) => void;
  continueQueue: (tabId:string) => Promise<void>;

  boot: () => Promise<void>;
  refreshGuard: () => Promise<void>;
  refreshCliVersion: (cwd?: string | null) => Promise<void>;
  refreshSessions: () => Promise<void>;
  refreshHarnessStatus: (catalogRefresh?: "startup" | "force", cwd?: string) => Promise<void>;
  refreshEnvironments: () => Promise<void>;
  refreshHarnessModels: (harness: HarnessId, force?: boolean, cwd?: string) => Promise<void>;
  /** `background` is for automatic triggers, `open` for a panel the user looks at, `force` for a click. */
  refreshHarnessUsage: (harness: HarnessId, reason?: "background" | "open" | "force") => Promise<void>;
  handleHarnessAuthChanged: (harness: HarnessId, generation?: number) => Promise<void>;
  checkHarnessUpdates: (
    harnesses?: HarnessId[],
    opts?: { manual?: boolean },
  ) => Promise<HarnessUpdateCheck[]>;
  runHarnessUpdate: (
    id: HarnessId,
    options?: { bypassGuard?: boolean; noTimeout?: boolean },
  ) => Promise<HarnessUpdateResult>;
  runAllHarnessUpdates: (ids?: HarnessId[]) => Promise<void>;
  loadHarnessChangelog: (id: HarnessId, targetVersion?: string | null) => Promise<void>;
  dismissHarnessUpdates: (ids: HarnessId[]) => void;
  clearHarnessUpdateResult: (id: HarnessId) => void;
  setHarness: (harness: HarnessId) => void;
  setAcpConfig: (configId: string, value: string) => Promise<void>;
  setAcpDefault: (harness: HarnessId, configId: string, value: string | null) => void;
  respondAcp: (requestId: string, optionId: string | null, target?: string, threadId?: string) => Promise<void>;
  answerCodex: (tabId: string, requestId: string, answers: Record<string, string> | null, threadId?: string) => Promise<void>;
  answerQuestion: (tabId: string, requestId: string, response: QuestionResponse, threadId?: string) => Promise<void>;
  refreshExtensions: (cwd?: string | null) => Promise<void>;
  checkAuth: (cwd: string) => Promise<void>;
  setGuardEnabled: (enabled: boolean) => Promise<void>;
  refreshLocalClaude: () => Promise<void>;
  refreshProvider: () => Promise<void>;
  openProvider: (view?: "restore") => void;
  closeProvider: () => void;
  saveProfile: (input: ProviderProfileInput) => Promise<ProviderState>;
  deleteProfile: (id: string) => Promise<ProviderState>;
  applyProvider: (id: string) => Promise<ProviderResult>;
  restoreProvider: () => Promise<ProviderResult>;
  openWorktreeDialog: (cwd: string) => void;
  closeWorktreeDialog: () => void;
  openWorktreeRemoveDialog: (space: WorktreeSpace) => void;
  closeWorktreeRemoveDialog: () => void;
  createWorktreeSpace: (args: WorktreeCreateArgs, unifiedBaseRef: string) => Promise<WorktreeCreateResult>;
  removeWorktreeSpace: (space: WorktreeSpace, opts: { deleteBranch: boolean; force: boolean }) => Promise<void>;
  newChat: (cwd: string, initialDraft?: string) => void;
  setTabCwd: (tabId: string, cwd: string) => void;
  setWelcomeCwd: (cwd: string) => void;
  openSessionSearchResult: (hit: SessionSearchHit) => Promise<void>;
  openSession: (summary: SessionSummary, initialAcpConfig?: Record<string, string>) => Promise<void>;
  selectTab: (tabId: string) => void;
  setDraft: (text: string) => void;
  recoverUnsent: (tabId: string, noticeId: string) => void;
  setDraftSegments: (segments: DraftSegment[], tabId?: string) => void;
  applyComposerHistory: (
    tabId: string,
    draft: ComposerDraftSnapshot,
    history: ComposerHistoryState | null,
  ) => void;
  applyComposerUndoSnapshot: (
    tabId: string,
    segments: DraftSegment[],
    attachments: AttachmentItem[],
  ) => void;
  addImages: (images: UserImage[]) => void;
  removeImage: (id: string) => void;
  addAttachments: (items: AttachmentItem[]) => void;
  addFilePaths: (paths: string[]) => Promise<AttachmentItem[]>;
  hydrateAttachment: (tabId: string, attachmentId: string, path: string) => Promise<void>;
  removeAttachment: (id: string) => void;
  enqueuePrompt: (text: string, tabId?: string, images?: UserImage[], attachments?: AttachmentItem[]) => void;
  updateQueuedPrompt: (
    index: number,
    text: string,
    tabId?: string,
    images?: UserImage[],
    attachments?: AttachmentItem[],
    expectedQueueId?: string,
  ) => void;
  removeQueuedPrompt: (index: number, tabId?: string, expectedQueueId?: string) => void;
  clearQueuedPrompts: (tabId?: string) => void;
  steerPrompt: (
    text: string,
    tabId?: string,
    images?: UserImage[],
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  sendQueuedNow: (index: number, tabId?: string, expectedQueueId?: string) => Promise<void>;
  compactContext: (tabId: string) => Promise<void>;
  send: () => Promise<void>;
  stop: (target?:string) => Promise<void>;
  setMode: (mode: UiMode) => Promise<void>;
  setModel: (model: string | null) => Promise<void>;
  setEffort: (effort: string | null) => Promise<void>;
  setFastMode: (enabled: boolean) => Promise<void>;
  respond: (requestId: string, decision: PermissionDecision, remember: boolean, target?: string, threadId?: string) => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => void;
  setSettingsOpen: (open: boolean, section?: SettingsSection) => void;
  notify: (text: string, level?: "info" | "warn" | "error") => void;
  showToast: (text: string, level?: "info" | "warn" | "error", action?: ToastAction) => void;
  dismissToast: () => void;
  stopProcess: (tabId: string) => Promise<boolean>;

  toggleSideChat: (tabId?: string) => void;
  openSideChat: (tabId?: string) => void;
  closeSideChat: (tabId?: string) => void;
  setSideChatFullscreen: (fullscreen: boolean, tabId?: string) => void;
  toggleSideChatFullscreen: (tabId?: string) => void;
  createSideChatThread: (tabId?: string) => string | null;
  selectSideChatThread: (threadId: string, tabId?: string) => void;
  closeSideChatThread: (threadId: string, tabId?: string) => void;
  setSideChoice: (mainId: string, threadId: string, key: "model" | "effort" | "fast", value: string) => void;
  setSidePermission: (mainId: string, threadId: string, value: string) => Promise<void>;
  setSideChatDraft: (text: string, tabId?: string, threadId?: string) => void;
  applySideChatHistory: (
    draft: SideChatDraftSnapshot,
    history: SideChatHistoryState | null,
    tabId?: string,
    threadId?: string,
  ) => void;
  applySideChatUndoSnapshot: (
    snapshot: { draft: string; attachments: AttachmentItem[]; quotes: SideChatQuote[] },
    tabId?: string,
    threadId?: string,
  ) => void;
  askInSideChat: (text: string, tabId?: string) => void;
  removeSideChatQuote: (quoteId: string, tabId?: string, threadId?: string) => void;
  addSideChatAttachments: (attachments: AttachmentItem[], tabId?: string, threadId?: string) => void;
  removeSideChatAttachment: (attachmentId: string, tabId?: string, threadId?: string) => void;
  sendSideChat: (
    promptOverride?: string,
    tabId?: string,
    threadId?: string,
    options?: SideChatSendOptions,
  ) => Promise<void>;
  updateSideChatQueuedPrompt: (
    index: number,
    text: string,
    tabId?: string,
    threadId?: string,
    attachments?: AttachmentItem[],
    expectedQueueId?: string,
  ) => void;
  removeSideChatQueuedPrompt: (
    index: number,
    tabId?: string,
    threadId?: string,
    expectedQueueId?: string,
  ) => void;
  clearSideChatQueuedPrompts: (tabId?: string, threadId?: string) => void;
  steerSideChatPrompt: (
    text: string,
    tabId?: string,
    threadId?: string,
    images?: UserImage[],
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  sendSideChatQueuedNow: (
    index: number,
    tabId?: string,
    threadId?: string,
    expectedQueueId?: string,
  ) => Promise<void>;
  stopSideChat: (tabId?: string, threadId?: string) => Promise<void>;
  clearSideChat: (tabId?: string, threadId?: string) => void;

  toggleRightPanel: (tabId?: string) => void;
  openRightLauncher: (tabId?: string) => void;
  chooseLauncherEntry: (kind: LauncherKind, tabId?: string, launcherTabId?: string) => void;
  openReviewTab: (tabId?: string) => void;
  openSubagentsTab: (tabId?: string, subagentId?: string | null) => void;
  openShellTask: (tabId: string, taskId: string, threadId?: string) => void;
  stopShellTask: (tabId: string, taskId: string, threadId?: string) => Promise<void>;
  selectSubagentInWorkbench: (tabId: string, subagentId: string | null) => void;
  syncTabSubagents: (tabId: string) => Promise<void>;
  openReviewInWorkbench: (opts?: {
    tabId?: string;
    filePath?: string;
    editGroupId?: string;
    turnKey?: string;
    source?: ReviewRevealSource;
    scopeHint?: ReviewScopeHint;
  }) => void;
  clearChatScrollRequest: (seq?: number) => void;
  jumpToChatTurn: (opts: {
    sessionKey: string;
    turnIndex: number;
    userItemId?: string | null;
    tabId?: string;
  }) => Promise<boolean>;
  openFilesTab: (tabId?: string) => void;
  openFileInWorkbench: (
    rawPath: string,
    opts?: {
      tabId?: string;
      cwd?: string;
      sessionId?: string;
      line?: number;
      column?: number;
      endLine?: number;
      knownRelative?: boolean;
      attachmentPreview?: boolean;
      newTab?: boolean;
      fromTree?: boolean;
      fromHistory?: boolean;
      sourceLocation?: FileNavLocation;
      rightTabId?: string;
      launcherTabId?: string;
      preloaded?: WorkspaceFileContent;
    },
  ) => Promise<boolean>;
  navigateFileHistory: (delta: -1 | 1, tabId?: string) => boolean;
  recordFileNavJump: (tabId: string, from: FileNavLocation, to: FileNavLocation) => void;
  moveRightTab: (tabId: string, id: string, overId: string) => void;
  selectFileTab: (tabId: string, path: string) => void;
  moveFileTab: (tabId: string, path: string, overPath: string) => void;
  closeFileTab: (tabId: string, path: string) => void;
  selectRightTab: (rightTabId: string, tabId?: string) => void;
  closeRightTab: (rightTabId: string, tabId?: string) => void;
  setRightPanelFullscreen: (fullscreen: boolean, tabId?: string) => void;
  toggleRightPanelFullscreen: (tabId?: string) => void;
  selectFullscreenMain: (tabId?: string, preserveFullscreen?: boolean) => void;
  setRightPanelWidth: (width: number) => void;
  setReviewListWidth: (width: number) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarHarnessFilter: (filter: "all" | HarnessId) => void;
  setReviewDiffMode: (mode: "unified" | "split") => void;
  setReviewDiffWrap: (wrap: boolean) => void;
  setReviewDiffSplitRatio: (ratio: number) => void;
  insertTextIntoMainDraft: (text: string, tabId?: string) => void;
  insertQuoteIntoDraft: (text: string, tabId?: string) => void;
  insertCodeRefIntoDraft: (
    ref: { path: string; startLine: number; endLine: number },
    tabId?: string,
  ) => void;
  generateCommitMessage: (params: GenerateCommitMessageParams) => Promise<string>;

  forkFromMessage: (tabId: string, itemId: string | null) => Promise<void>;
  forkAcpSession: (tabId: string, itemId?: string | null) => Promise<void>;
  recallMessage: (tabId: string, itemId: string) => Promise<void>;

  togglePin: (key: string) => void;
  toggleArchive: (key: string) => void;
  archiveSessions: (keys: string[]) => void;
  archiveInactiveSessions: (plans: readonly ScheduledMessage[]) => void;
  deleteArchivedSession: (key: string) => Promise<boolean>;
  deleteAllArchivedSessions: (confirmedKeys?: readonly string[]) => Promise<number>;
  addProject: (cwd: string) => void;
  removeProject: (cwd: string) => void;
  renameSession: (key: string, title: string) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setSidebarView: (view: SidebarView) => void;
  setSidebarNavStyle: (style: SidebarNavStyle) => void;
  setSidebarSort: (sort: SidebarSort) => void;
  toggleSidebarCollapsed: () => void;
  toggleProjectCollapsed: (cwd: string) => void;
  moveSessionOrder: (fromKey: string, toKey: string, seedKeys?: string[]) => void;
  moveProjectOrder: (fromCwd: string, toCwd: string, seedCwds?: string[]) => void;
  moveProjectCard: (fromId: string, toId: string, seedIds?: string[]) => void;
}

let eventQueue: SessionEventPayload[] = [];
let flushScheduled = false;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let acpListTimer: ReturnType<typeof setTimeout> | null = null;
let acpListLastRun = 0;
const acpListsInFlight = new Map<HarnessId, Promise<void>>();
let codexSyncInFlight: Promise<void> | null = null;
const usageInFlight = new Set<HarnessId>();
const usageForceInFlight = new Set<HarnessId>();
const usageEpoch = new Map<HarnessId, number>();
const harnessAuthGen = new Map<HarnessId, number>();
const authRecycleInFlight = new Map<string, Promise<void>>();
const mainStartsInFlight = new Map<string, { cancelled: boolean; promise: Promise<boolean> }>();
const mainStopsInFlight = new Map<string, Promise<void>>();
const mainStarting = new Set<string>();
const cancelledMainProcesses = new Set<string>();
interface MainPromptPreparation {
  cancelled: boolean;
  dispatched: boolean;
  onCancel: () => void;
  provisionalItems: Set<Item>;
  capture: AbortController;
}
const preparingMainPrompts = new Map<string, MainPromptPreparation>();
interface CatalogRefreshAttempt {
  revision: number;
  version: string | null;
}

interface CatalogRefreshState {
  harness: HarnessId;
  cwd?: string;
  revision: number;
  lastAttempt?: CatalogRefreshAttempt;
  pending?: CatalogRefreshAttempt & { promise: Promise<void> };
  watching?: boolean;
}

const catalogRefreshes = new Map<string, CatalogRefreshState>();
const startupCatalogRefreshes = new Set<HarnessId>();
let harnessUpdateCheckDepth = 0;
const harnessUpdateInFlight = new Map<HarnessId, Promise<HarnessUpdateResult>>();
const knownSideSessionIds = new Set<string>();
const sideAttachInFlight = new Map<string, Promise<void>>();
const sideStopInFlight = new Map<string, Promise<boolean>>();
const sideStopFailed = new Set<string>();
const sideDeleteInFlight = new Map<string, Promise<void>>();
const forkInFlight = new Set<string>();
const recallInFlight = new Set<string>();
const modeSwitchInFlight = new Set<string>();
let scheduleWakeCallback: (() => void) | null = null;
export function setScheduleWakeCallback(callback: (() => void) | null): void {
  scheduleWakeCallback = callback;
}
function notifyScheduleWake(): void {
  scheduleWakeCallback?.();
}
let extensionsRequest = 0;
let sideStartSeq = 0;
const previewAgy = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("scenario") === "agy";
let recentHarness: HarnessId = previewAgy ? "antigravity" : loadRecentHarness();
const QUOTA_FRESH_MS = 60_000;
const QUOTA_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];

function usesDiscoveredCatalog(harness: HarnessId): boolean {
  return harness === "kimi" || isWorkspaceCatalogHarness(harness);
}

function hasCliCatalog(harness: HarnessId): boolean {
  return harness !== "claude" && !isPluginId(harness);
}

function activeCatalogTab(state: Pick<AppState, "tabs" | "activeTabId" | "welcomeTab">): TabState {
  return (state.activeTabId ? state.tabs[state.activeTabId] : undefined) ?? state.welcomeTab;
}

function catalogRefreshState(harness: HarnessId, cwd?: string): CatalogRefreshState {
  const scope = isWorkspaceCatalogHarness(harness) ? harnessCatalogCwd(cwd) : undefined;
  const key = JSON.stringify([harness, scope]);
  let refresh = catalogRefreshes.get(key);
  if (!refresh) {
    refresh = { harness, cwd: scope, revision: 0 };
    catalogRefreshes.set(key, refresh);
  }
  return refresh;
}

function refreshAffectedHarnessCatalog(harness: HarnessId, cwd?: string): Promise<void> {
  if (!hasCliCatalog(harness)) return Promise.resolve();
  const state = useApp.getState();
  const visible = new Set([harnessCatalogCwd(activeCatalogTab(state).cwd)]);
  if (isWorkspaceCatalogHarness(harness)) {
    for (const tab of Object.values(state.tabs)) {
      if (tab.harness === harness && !state.workspace.archivedIds.includes(tab.id) &&
        (!tab.chat.sessionId || !state.workspace.archivedIds.includes(tab.chat.sessionId))) visible.add(harnessCatalogCwd(tab.cwd));
    }
    if (cwd !== undefined) {
      const scope = harnessCatalogCwd(cwd);
      catalogRefreshState(harness, scope).revision++;
      return visible.has(scope) ? state.refreshHarnessModels(harness, true, scope) : Promise.resolve();
    }
    const scopes = new Set(Object.keys(state.harnessCatalog.workspaces?.[harness] ?? {}));
    for (const refresh of catalogRefreshes.values()) {
      if (refresh.harness === harness && refresh.cwd !== undefined) scopes.add(refresh.cwd);
    }
    for (const scope of scopes) {
      if (!visible.has(scope)) catalogRefreshState(harness, scope).revision++;
    }
  }
  return Promise.all([...visible].map((scope) => {
    catalogRefreshState(harness, scope).revision++;
    return state.refreshHarnessModels(harness, true, scope);
  })).then(() => undefined);
}

function discoveredCatalogOptions(
  harness: HarnessId,
  response: HarnessCatalogResponse,
  entry?: HarnessCatalogEntry,
  observations = entry?.configOptions,
) {
  const options = buildDiscoveredAcpOptions({
    capabilities: response.models,
    defaultModel: response.defaultModel,
    modelTemplate: findAcpConfigOption(observations, "model"),
    thoughtTemplate: findAcpConfigOption(observations, "thought_level"),
    thoughtConfigId: harness === "kimi" ? "thinking" : harness === "opencode" ? "effort" : undefined,
    thoughtLevelsByModel: entry?.thoughtLevelsByModel,
  });
  const mode = findAcpConfigOption(observations, "mode") ?? findAcpConfigOption(entry?.configOptions, "mode");
  return mode?.options.length ? [...options, { ...mode, currentValue: "" }] : options;
}

function harnessCatalogFromResponse(
  state: Pick<AppState, "acpDefaults">,
  harness: HarnessId,
  previous: HarnessCatalogEntry | undefined,
  response: HarnessCatalogResponse,
  agentVersion: string | undefined,
  updatedAtMs: number,
): HarnessCatalogEntry {
  const configOptions = harness === "codex" ? codexOptions(response.models)
    : harness === "antigravity" ? buildAntigravityOptions({
        capabilities: response.models,
        existingOptions: previous?.configOptions,
        preferredModel: state.acpDefaults[harness]?.model,
        preferredThought: state.acpDefaults[harness]?.thought_level,
        preferCapabilities: true,
      })
    : discoveredCatalogOptions(harness, response, previous);
  return {
    configOptions,
    modelCapabilities: response.models,
    thoughtLevelsByModel: previous?.thoughtLevelsByModel,
    ...(response.defaultMode ? { defaultMode: response.defaultMode } : {}),
    ...(response.defaultModel ? { defaultModel: response.defaultModel } : {}),
    ...(agentVersion ? { agentVersion } : {}),
    updatedAtMs,
  };
}

function isAcpCatalogObservation(event: SessionEventPayload["event"]): boolean {
  return event.kind === "acp_ready" || event.kind === "acp_config" ||
    (event.kind === "acp_update" && (event.update as { sessionUpdate?: string } | null)?.sessionUpdate === "config_option_update");
}

function freshAcpConfig(defaults: AcpDefaults, harness: HarnessId): Record<string, string> {
  const config = { ...defaults[harness] };
  if (harness === "kimi") delete config.mode;
  return config;
}

function resumedAcpConfig(defaults: AcpDefaults, harness: HarnessId): Record<string, string> {
  if (harness === "codex") return { mode: defaults.codex?.mode ?? "review" };
  // Native model, effort and mode come from the session. Antigravity's Turbo
  // choice exists only on the process command line and cannot be replayed.
  if (harness === "antigravity" && defaults.antigravity?.mode === ACP_TURBO_MODE) {
    return { mode: ACP_TURBO_MODE };
  }
  return {};
}

function clearAcpThought(config: Record<string, string>, thoughtId: string): void {
  for (const id of Object.keys(config)) {
    if (id === thoughtId || isAcpThoughtConfigId(id)) delete config[id];
  }
}

function quotaOrder(key: string): number {
  const index = QUOTA_ORDER.indexOf(key);
  return index < 0 ? QUOTA_ORDER.length : index;
}

function isTurnEnd(event: SessionEventPayload["event"]): boolean {
  return event.kind === "acp_turn_end" || (event.kind === "cli" && event.value.type === "result");
}

function isQuotaOrAuthFailureText(text: string | undefined): boolean {
  if (!text) return false;
  return /\b(quota|rate[_ ]?limit|usage[_ ]?limit|resource[_ ]?exhausted|429|unauthenticated|unauthorized|authentication|not signed in|not logged in)\b|限额|额度上限|未登录/i.test(text);
}

function stopProcessForAuthRecycle(processId: string, harness: HarnessId): Promise<void> {
  const existing = authRecycleInFlight.get(processId);
  if (existing) return existing;
  const stopping = (
    isAcp(harness)
      ? bridge.acpStopWait(processId).then(() => undefined)
      : bridge.stopSession(processId)
  )
    .catch(() => undefined)
    .finally(() => {
      if (authRecycleInFlight.get(processId) === stopping) {
        authRecycleInFlight.delete(processId);
        notifyScheduleWake();
      }
    });
  authRecycleInFlight.set(processId, stopping);
  return stopping;
}

async function stopMainProcessAndWait(tabId: string, harness: HarnessId): Promise<void> {
  if (isAcp(harness)) {
    if (!await bridge.acpStopWait(tabId)) throw new Error(msg("会话仍在退出，请稍后再试"));
  } else await bridge.stopSession(tabId);
}

let toastSeq = 0;
let fileRevealSeq = 0;
let reviewRevealSeq = 0;
let chatScrollSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const activeEphemeralProcesses = new Set<string>();

const SIDE_CLAUDE_INIT_TIMEOUT_MS = 8_000;
const TURN_START_CAPTURE_WAIT_MS = 400;

type SideInitOutcome = "ready" | "cancelled" | "exited" | "timeout";

interface SideInitWaiter {
  token: number;
  resolve: (outcome: SideInitOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

const sideInitWaiters = new Map<string, SideInitWaiter>();

function registerSideInitWaiter(btwTabId: string, token: number): Promise<SideInitOutcome> {
  settleSideInitWaiter(btwTabId, "cancelled");
  return new Promise<SideInitOutcome>((resolve) => {
    const timer = setTimeout(() => {
      const current = sideInitWaiters.get(btwTabId);
      if (current && current.token === token) {
        sideInitWaiters.delete(btwTabId);
        resolve("timeout");
      }
    }, SIDE_CLAUDE_INIT_TIMEOUT_MS);
    sideInitWaiters.set(btwTabId, { token, resolve, timer });
  });
}

function settleSideInitWaiter(
  btwTabId: string,
  outcome: Exclude<SideInitOutcome, "timeout">,
  expectedToken?: number,
): void {
  const waiter = sideInitWaiters.get(btwTabId);
  if (!waiter) return;
  if (expectedToken !== undefined && waiter.token !== expectedToken) return;
  clearTimeout(waiter.timer);
  sideInitWaiters.delete(btwTabId);
  waiter.resolve(outcome);
}

function resolveLatestRealUserTurn(items: readonly Item[]): { turnIndex: number; userItemId: string } {
  let count = 0;
  let lastId = "";
  for (const item of items) {
    if (item.kind !== "user") continue;
    if (item.inlineReply) continue;
    if (item.images.length === 0 && isInterruptedUserText(item.text)) continue;
    count += 1;
    lastId = item.id;
  }
  return { turnIndex: Math.max(0, count - 1), userItemId: lastId };
}

async function prefetchTurnCapture(cwd: string): Promise<WorkspaceTreeCapture | null> {
  if (!cwd) return null;
  try {
    return await bridge.reviewCaptureTrees(cwd);
  } catch {
    return null;
  }
}

async function triggerTurnStartCapture(
  tabId: string,
  promptText: string,
  nextUserItemId?: string,
  prefetchedCapture?: Promise<WorkspaceTreeCapture | null>,
): Promise<void> {
  const tab = useApp.getState().tabs[tabId];
  if (!tab || !tab.cwd) return;
  const sessionKey = resolveSessionKey(tab);
  const latest = resolveLatestRealUserTurn(tab.chat.items);
  const turnIndex = nextUserItemId ? (latest.userItemId ? latest.turnIndex + 1 : 0) : latest.turnIndex;
  const userItemId = nextUserItemId ?? latest.userItemId;
  const capturePromise = useReviewStore
    .getState()
    .beginTurnCapture({
      sessionKey,
      cwd: tab.cwd,
      turnIndex,
      userItemId,
      promptText,
      signal: preparingMainPrompts.get(tabId)?.capture.signal,
      ...(prefetchedCapture ? { prefetchedCapture } : {}),
    })
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      capturePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TURN_START_CAPTURE_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function canLaunchClaude(state: AppState): boolean {
  return !state.switchingGuard && (
    state.guardEnabled === false ? Boolean(state.localClaudeBin) : state.guard?.canLaunch === true
  );
}

export function claudeUnavailableReason(state: AppState): string {
  if (state.switchingGuard) return msg("正在切换 Claude 运行环境");
  if (state.guardEnabled === false) {
    return state.localClaudeBin === null ? msg("未检测到 Claude Code CLI，请先安装 claude") : msg("正在检测本机 Claude Code CLI");
  }
  if (state.guardEnabled === null && !state.guard) return msg("正在初始化 Claude 运行环境");
  const guard = state.guard;
  if (!guard) return msg("正在检查 ClaudeGuard 状态");
  const detail = guard.reason ? ` · ${guard.reason}` : "";
  if (!guard.reachable) return guard.reason || msg("ClaudeGuard 暂不可用");
  switch (guard.gateCode) {
    case "cli_missing": return msg("未检测到 Claude Code CLI，请先安装 claude");
    case "proxy_incomplete": return msg("ClaudeGuard 未提供完整的代理环境，请重启 ClaudeGuard 后重试");
    case "manual_paused": return msg("ClaudeGuard 已手动暂停外网，请在 ClaudeGuard 中恢复");
    case "exit_not_selected":
    case "setup_required": return msg("ClaudeGuard 尚未完成出口设置，请打开 ClaudeGuard 选择出口节点");
    case "core_offline": return msg("ClaudeGuard 独立核心未运行{detail}", { detail });
    case "exit_policy_failed": return msg("ClaudeGuard 出口校验未通过{detail}", { detail });
    default: return msg("Guard 闸门未开放{detail}", { detail });
  }
}

export type ClaudeUnavailableAction = "open-guard" | "claude-settings" | null;

export function claudeUnavailableAction(state: AppState): ClaudeUnavailableAction {
  if (state.switchingGuard || canLaunchClaude(state)) return null;
  if (state.guardEnabled === false) return state.localClaudeBin === null ? "claude-settings" : null;
  const guard = state.guard;
  if (!guard) return null;
  if (guard.reachable) return guard.gateCode === "cli_missing" ? "claude-settings" : "open-guard";
  return guard.gateCode === "guard_not_installed" ? null : "open-guard";
}

const ACP_COMMANDS: Partial<Record<HarnessId, string>> = { codex: "codex", antigravity: "agy", pi: "pi & pi-acp", opencode: "opencode", kimi: "kimi" };

export function acpMissingReason(state: AppState, harness: HarnessId): string | null {
  if (isPluginId(harness)) {
    const plugin = state.plugins.find(p => p.id === harness);
    if (plugin?.status === "ready" && plugin.enabled) return null;
    return (plugin ? pluginMessage(plugin) : msg("插件未加载")) + msg("，请查看设置中的运行环境插件");
  }
  if (!isAcp(harness) || state.harnessStatuses[harness]?.installed !== false) return null;
  return msg("未检测到 {label} CLI，请安装 {command} 后点击重新检测", { label: harnessLabel(harness), command: ACP_COMMANDS[harness] ?? harness });
}

export function rejectsImages(tab: TabState) {
  return isAcp(tab.harness) && (tab.chat.acp?.supportsImages === false || !hasCapability(tab.harness, "chat.images"));
}

export function rejectsSideChatImages(tab: TabState, thread?: Pick<SideChatThread, "chat"> | null) {
  return rejectsImages(tab) || (isAcp(tab.harness) && thread?.chat.acp?.supportsImages === false);
}

// Worker dispatch uses ordinary sessions, independently of Router tool isolation.
export function canRunWorker(state: AppState, harness: HarnessId): boolean {
  if (!HARNESSES.some(h => h.id === harness)) return false;
  if (harness === "claude") return canLaunchClaude(state);
  return isPluginId(harness) ? acpMissingReason(state, harness) === null
    : state.harnessStatuses[harness]?.installed === true;
}

export function commitRuntime(choice: CommitHarness, source: HarnessId): HarnessId {
  return choice === "auto" ? source : choice;
}

export function commitUnavailableReason(state: AppState, harness: HarnessId): string {
  const claudeOk = canLaunchClaude(state);
  const codexErr = acpMissingReason(state, "codex");
  const agyErr = acpMissingReason(state, "antigravity");
  const resolved = resolveCommitRuntime({
    choice: harness === "claude" || harness === "codex" || harness === "antigravity" ? harness : "auto",
    sourceHarness: harness,
    availability: {
      claudeAvailable: claudeOk,
      claudeUnavailableReason: claudeOk ? null : claudeUnavailableReason(state),
      codexAvailable: codexErr === null,
      codexUnavailableReason: codexErr,
      antigravityAvailable: agyErr === null,
      antigravityUnavailableReason: agyErr,
    },
  });
  if (harness !== "claude" && harness !== "codex" && harness !== "antigravity") {
    return msg("请在实验性功能中选择提交信息运行环境");
  }
  return resolved.unavailableReason ?? "";
}

export function canLaunchTab(state: AppState, tab: TabState): boolean {
  return isAcp(tab.harness) ? acpMissingReason(state, tab.harness) === null : canLaunchClaude(state);
}

export function tabUnavailableReason(state: AppState, tab: TabState): string {
  return isAcp(tab.harness) ? acpMissingReason(state, tab.harness) ?? "" : claudeUnavailableReason(state);
}

type Availability = "yes" | "no" | "unknown";

function harnessAvailability(state: AppState): Record<HarnessId, Availability> {
  const acp = (id: HarnessId): Availability => {
    const status = state.harnessStatuses[id];
    return status === undefined ? "unknown" : status.installed ? "yes" : "no";
  };
  const claude: Availability = state.guardEnabled === true
    ? "yes"
    : state.guardEnabled === false
      ? (state.localClaudeBin ? "yes" : state.localClaudeBin === null ? "no" : "unknown")
      : "unknown";
  return Object.fromEntries(HARNESSES.map(({ id }) => [id, id === "claude" ? claude : acp(id)])) as Record<HarnessId, Availability>;
}

export function chooseWelcomeHarness(): void {
  const state = useApp.getState();
  const welcome = state.welcomeTab;
  if (!state.needsHarnessChoice || previewAgy || state.activeTabId || state.settings.defaultHarness !== "recent") return;
  const untouched = isUntouchedNewChat(welcome) && !welcome.draft &&
    welcome.segments.length === 0 && welcome.attachments.length === 0 && welcome.images.length === 0;
  if (!untouched) return;
  const availability = harnessAvailability(state);
  if (Object.values(availability).includes("unknown")) return;
  const installed = HARNESSES.map((item) => item.id).filter((id) => availability[id] === "yes");
  if (installed.length === 0) return;
  if (installed.length === 1) {
    state.setHarness(installed[0]);
    return;
  }
  if (installed.includes("claude")) return;
  const tentative: HarnessId = installed[0];
  if (welcome.harness === tentative) return;
  recentHarness = tentative;
  useApp.setState((current) => ({
    welcomeTab: {
      ...current.welcomeTab,
      harness: tentative,
      acpConfig: freshAcpConfig(current.acpDefaults, tentative),
      chat: { ...current.welcomeTab.chat, harness: tentative, acp: undefined },
    },
  }));
}

async function refreshCodexSessions(ids?: string[]) {
  const isFull = ids === undefined;
  const targetIds = ids ?? codexIds();
  const running = (async () => {
    try {
      for (let start = 0; start < targetIds.length; start += 100) {
        const group = targetIds.slice(start, start + 100);
        let cursor: string | undefined;
        do {
          const page = await bridge.codexHistory({ recent: false, ids: group, cursor });
          useApp.setState(state => ({ sessions: mergeCodex(state.sessions, page.data) }));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
      }
      if (isFull) {
        useApp.setState((state) => (
          state.sessionsLoaded.codex ? state : { sessionsLoaded: { ...state.sessionsLoaded, codex: true } }
        ));
      }
    } catch (error) {
      useApp.getState().showToast(msg("无法读取 Codex 历史：{error}", { error: errorText(error) }), "warn");
    }
  })();
  codexSyncInFlight = running;
  try {
    await running;
  } finally {
    if (codexSyncInFlight === running) {
      codexSyncInFlight = null;
      notifyScheduleWake();
    }
  }
}

async function refreshAcpHistory(harness: HarnessId) {
  if (harness === "kimi") {
    const linked = new Set(kimiIds());
    if (linked.size === 0) {
      useApp.setState((state) => ({
        sessions: state.sessions.filter((s) => s.harness !== "kimi"),
        sessionsLoaded: state.sessionsLoaded.kimi
          ? state.sessionsLoaded
          : { ...state.sessionsLoaded, kimi: true },
      }));
      return;
    }
    const sessions = await bridge.acpListSessions("kimi");
    useApp.setState((state) => ({
      sessions: mergeKimi(state.sessions, sessions),
      sessionsLoaded: state.sessionsLoaded.kimi
        ? state.sessionsLoaded
        : { ...state.sessionsLoaded, kimi: true },
    }));
    return;
  }
  const sessions = await bridge.acpListSessions(harness);
  if (isPluginId(harness) && !hasCapability(harness, "session.list")) return;
  const converted: SessionSummary[] = sessions.map((session) => {
    let cwd = session.cwd;
    if (harness === "antigravity" && cwd.includes("%")) {
      try { cwd = decodeURIComponent(cwd); } catch { /* keep undecoded */ }
    }
    const parsed = session.updatedAt ? Date.parse(session.updatedAt) : 0;
    return { id: sessionKeyFor(harness, session.sessionId), path: "", cwd, projectName: projectNameOf(cwd),
      title: session.title || "新会话", modifiedAtMs: parsed > 0 ? parsed : 0, harness };
  });
  useApp.setState(state => ({
    sessions: [
      ...state.sessions.filter(s => s.harness !== harness),
      ...converted.filter(s => s.id && s.cwd && !routerPath(s.cwd) && (isExternalAcp(harness)
        ? !state.workspace.hiddenAcpSessions.includes(harness + ":" + s.id)
        : !knownSideSessionIds.has(s.id) && !state.workspace.acpSideSessionIds.includes(s.id))),
    ],
    sessionsLoaded: state.sessionsLoaded[harness]
      ? state.sessionsLoaded
      : { ...state.sessionsLoaded, [harness]: true },
  }));
}

function refreshAcpHistoryOnce(id: HarnessId) {
  if (acpListsInFlight.has(id) || !hasCapability(id, "session.list")) return;
  const request = refreshAcpHistory(id).catch(() => {
    // Keep previously discovered sessions if list is temporarily unavailable.
  }).finally(() => {
    acpListsInFlight.delete(id);
    notifyScheduleWake();
  });
  acpListsInFlight.set(id, request);
}

// Plugin reads never delay built-in discovery or project ordering.
function pendingBuiltinLists() {
  return BUILTINS.flatMap(({ id }) => acpListsInFlight.get(id) ?? []);
}

function scheduleAcpList(force = false) {
  const agents = HARNESSES.filter(h => h.protocol === "acp" && hasCapability(h.id, "session.list")
    && useApp.getState().harnessStatuses[h.id]?.installed).map(h => h.id);
  if (!agents.length) return;
  if (force && acpListTimer) {
    clearTimeout(acpListTimer);
    acpListTimer = null;
  }
  const delay = force ? 0 : Math.max(0, acpListLastRun + 15_000 - Date.now());
  const acpListInFlight = pendingBuiltinLists().length > 0;
  if (acpListInFlight || delay > 0) {
    if (!acpListTimer) acpListTimer = setTimeout(() => { acpListTimer = null; scheduleAcpList(force); }, Math.max(delay, acpListInFlight ? 1000 : 1));
    return;
  }
  acpListLastRun = Date.now();
  agents.forEach(refreshAcpHistoryOnce);
}

function hideAcpSession(harness: HarnessId, id: string) {
  useApp.setState(state => {
    const key = harness + ":" + id;
    if (state.workspace.hiddenAcpSessions.includes(key)) return {};
    const workspace = { ...state.workspace, hiddenAcpSessions: [...state.workspace.hiddenAcpSessions, key] };
    saveWorkspaceMeta(workspace);
    return { workspace, sessions: state.sessions.filter(s => s.harness !== harness || s.id !== id) };
  });
}

function rememberSideSession(id: string, harness: HarnessId) {
  if (isExternalAcp(harness)) return hideAcpSession(harness, sessionKeyFor(harness, id));
  knownSideSessionIds.add(id);
  useApp.setState((state) => {
    const workspace = { ...state.workspace, acpSideSessionIds: [...new Set([...state.workspace.acpSideSessionIds, id])] };
    saveWorkspaceMeta(workspace);
    return { workspace, sessions: state.sessions.filter((session) => session.harness !== "antigravity" || session.id !== id) };
  });
}

async function deleteSideSession(harness: HarnessId, id: string) {
  if (harness !== "antigravity") return;
  const existing = sideDeleteInFlight.get(id);
  if (existing) return existing;
  const deleting = (async () => {
    try {
      if (await bridge.acpDeleteSessions(harness, [id]) !== 1) return;
      useApp.setState((state) => {
        const workspace = { ...state.workspace, acpSideSessionIds: state.workspace.acpSideSessionIds.filter((item) => item !== id) };
        saveWorkspaceMeta(workspace);
        return { workspace };
      });
    } catch {
      // Retain the ID for the next boot-time cleanup.
    }
  })();
  sideDeleteInFlight.set(id, deleting);
  try { await deleting; } finally {
    if (sideDeleteInFlight.get(id) === deleting) sideDeleteInFlight.delete(id);
  }
}

async function stopSideProcessAndWait(processId: string): Promise<boolean> {
  const existing = sideStopInFlight.get(processId);
  if (existing) return existing;
  const stopping = bridge.acpStopWait(processId);
  sideStopInFlight.set(processId, stopping);
  try {
    const stopped = await stopping;
    if (stopped) sideStopFailed.delete(processId);
    else sideStopFailed.add(processId);
    return stopped;
  } catch (error) {
    sideStopFailed.add(processId);
    throw error;
  } finally {
    if (sideStopInFlight.get(processId) === stopping) sideStopInFlight.delete(processId);
  }
}

async function closeSideProcess(mainId: string, thread: SideChatThread, harness: HarnessId) {
  const processId = sideChatProcessId(mainId, thread.id);
  settleSideInitWaiter(processId, "cancelled");
  try {
    if (isAcp(harness)) {
      if (!await stopSideProcessAndWait(processId)) return;
    } else await bridge.stopSession(processId);
    await sideAttachInFlight.get(processId);
  } catch { return; }
  if (isAcp(harness) && thread.acpSessionId && useApp.getState().workspace.acpSideSessionIds.includes(thread.acpSessionId)) {
    await deleteSideSession(harness, thread.acpSessionId);
  }
}

let queuedPromptIdCounter = 0;

function nextQueuedPromptId(): string {
  queuedPromptIdCounter += 1;
  return `q-${Date.now().toString(36)}-${queuedPromptIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function ensureAlignedQueueIds(prompts: readonly string[], existing?: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < prompts.length; i += 1) {
    const candidate = existing?.[i];
    const id =
      typeof candidate === "string" && candidate.length > 0 && !seen.has(candidate)
        ? candidate
        : nextQueuedPromptId();
    seen.add(id);
    out.push(id);
  }
  return out;
}

function uncertainDelivery(error: unknown) {
  return (error as { code?: string })?.code === "io";
}

function normalizeTabQueuedIds(tab: TabState): TabState {
  const len = tab.queuedPrompts.length;
  const cur = tab.task?.queuedIds;
  if (len === 0) {
    if (tab.queueHold || cur?.length) return { ...tab, queueHold: undefined, task: { ...tab.task, queuedIds: [] } };
    return tab;
  }
  if (alignedQueueIds(cur, len) && new Set(cur).size === len) return tab;
  return { ...tab, task: { ...tab.task, queuedIds: ensureAlignedQueueIds(tab.queuedPrompts, cur) } };
}

function resolveSideQueuedItemAttachments(
  thread: Pick<SideChatThread, "queuedImages" | "queuedAttachments"> | undefined,
  index: number,
): AttachmentItem[] {
  return resolveQueuedItemAttachments(thread, index);
}

function normalizeSideThreadQueuedIds(thread: SideChatThread): SideChatThread {
  const queue = thread.queuedPrompts ?? [];
  const len = queue.length;
  if (len === 0) {
    if (
      !thread.queueHold && (thread.queuedIds?.length ?? 0) === 0 &&
      thread.queuedImages === undefined &&
      thread.queuedAttachments === undefined
    ) {
      return thread;
    }
    return {
      ...thread,
      queueHold: undefined,
      queuedIds: undefined,
      queuedImages: undefined,
      queuedAttachments: undefined,
    };
  }
  const cur = thread.queuedIds;
  if (alignedQueueIds(cur, len) && new Set(cur).size === len) return thread;
  return { ...thread, queuedIds: ensureAlignedQueueIds(queue, cur) };
}

// A replay, an exit and a rejected stdin write can all refer to the same
// injection. Only the path that still owns its id may restore it to the queue.
function withdrawInjection(t: TabState | SideChatThread, id: string) {
  const index = t.injectedIds?.indexOf(id) ?? -1;
  if (index < 0) return;
  const without = <T,>(values?: T[]) =>
    values && values.length > 1 ? values.filter((_, i) => i !== index) : undefined;
  return {
    injectedPrompts: without(t.injectedPrompts) ?? [],
    injectedIds: without(t.injectedIds),
    injectedImages: without(t.injectedImages),
    injectedAttachments: without(t.injectedAttachments),
  };
}

function queueRows(prompts: string[], task?: TaskInfo) {
  const ids = ensureAlignedQueueIds(prompts, task?.queuedIds);
  return prompts.map((prompt, i) => ({
    prompt, id: ids[i], at: task?.queuedAt?.[i] ?? Date.now(),
    operation: task?.routerQueue?.[i] ?? null, attachments: resolveQueuedItemAttachments(task, i),
  }));
}

function offerQueueUndo(tab: TabState, index?: number, thread?: SideChatThread) {
  const original = thread ? queueRows(thread.queuedPrompts ?? [], thread) : queueRows(tab.queuedPrompts, tab.task);
  const removed = index === undefined ? original : original.slice(index, index + 1);
  if (!removed.length) return;
  const nextId = index === undefined ? undefined : original[index + 1]?.id;
  const previousId = index ? original[index - 1]?.id : undefined;
  const endedAt = Date.now();
  for (const row of removed) updateJob(row.operation, { status: "cancelled", endedAt });
  useApp.getState().showToast(msg("已删除 {count} 条排队消息", { count: removed.length }), "info", {
    label: msg("撤销"),
    run: () => {
      const state = useApp.getState();
      const current = state.tabs[tab.id];
      if (!current || current.cwd !== tab.cwd || current.harness !== tab.harness ||
          (tab.chat.sessionId && current.chat.sessionId !== tab.chat.sessionId)) return;
      const side = thread && state.sideChats[tab.id]?.threads.find(t => t.id === thread.id);
      if (thread && !side) return;
      const rows = side ? queueRows(side.queuedPrompts ?? [], side) : queueRows(current.queuedPrompts, current.task);
      const ids = new Set(rows.map(r => r.id));
      if (removed.some(r => ids.has(r.id))) return;
      const next = rows.findIndex(r => r.id === nextId);
      const prev = rows.findIndex(r => r.id === previousId);
      rows.splice(next >= 0 ? next : prev >= 0 ? prev + 1 : 0, 0, ...removed);
      const queuedPrompts = rows.map(r => r.prompt);
      const queuedAttachments = rows.map(r => r.attachments);
      const data = {
        queuedIds: rows.map(r => r.id),
        queuedAttachments,
        queuedImages: queuedAttachments.map(attachmentsToUserImages),
      };
      if (side) {
        useApp.setState(withSideChatThread(state, tab.id, side.id, t => ({
          ...t, ...data, queuedPrompts,
          queueHold: thread?.queueHold === "uncertain" ? "uncertain" : (t.queueHold ?? thread?.queueHold),
        })));
      } else {
        const task = {
          ...current.task, ...data, queuedAt: rows.map(r => r.at),
          routerQueue: rows.some(r => r.operation) ? rows.map(r => r.operation) : undefined,
        };
        useApp.setState({ tabs: { ...state.tabs, [tab.id]: {
          ...current, task, queuedPrompts,
          queueHold: tab.queueHold === "uncertain" ? "uncertain" : (current.queueHold ?? tab.queueHold),
        } } });
        for (const row of removed) updateJob(row.operation, { status: "queued" }, endedAt);
      }
    },
  });
}

function offerClosedSideQueue(mainId: string, thread?: SideChatThread) {
  if (!thread?.queuedPrompts?.length && !thread?.injectedPrompts?.length) return;
  const owner = useApp.getState().tabs[mainId];
  if (!owner) return;
  const saved = restoreSideInjectedFields(thread);
  useApp.getState().showToast(msg("侧聊已关闭"), "info", {
    label: msg("恢复队列"),
    run: () => {
      const state = useApp.getState();
      const tab = state.tabs[mainId];
      if (!tab || tab.harness !== owner.harness || tab.cwd !== owner.cwd) return;
      const restored: SideChatThread = {
        ...makeSideChatThread(tab.cwd, 1, tab.harness, inheritSideChatPermissions(state, tab)),
        title: saved.title, queuedPrompts: saved.queuedPrompts, queuedIds: saved.queuedIds,
        queuedImages: saved.queuedImages, queuedAttachments: saved.queuedAttachments,
        queueHold: thread.injectedPrompts?.length ? "uncertain" : saved.queueHold ?? "restored",
      };
      const rt = rightTabForThread(restored);
      useApp.setState(withPanels(state, mainId, (sp, rp) => ({
        sidePanel: { ...sp, open: true, activeId: restored.id, threads: [...sp.threads, restored] },
        rightPanel: { ...rp, open: true, fullscreenMainActive: false, activeId: rt.id, tabs: [...rp.tabs, rt] },
      })));
    },
  });
}

function confirmCloseSideChat(thread: SideChatThread): boolean {
  if (!thread.draft.trim() && !thread.quotes?.length && !thread.attachments?.length &&
      !thread.queuedPrompts?.length && !thread.injectedPrompts?.length) return true;
  return typeof window === "undefined" || typeof window.confirm !== "function" ||
    window.confirm(msg("此侧聊有草稿或待发送的消息，确定关闭并丢弃吗？"));
}

function restoreSideInjectedFields(t: SideChatThread): SideChatThread {
  const injected = t.injectedPrompts ?? [];
  if (injected.length === 0) return t;
  const existingQueue = t.queuedPrompts ?? [];
  const injectedImgs = t.injectedImages;
  const existingQueuedImgs = t.queuedImages;
  const nextQueuedImages =
    injectedImgs?.some((imgs) => imgs.length > 0) || existingQueuedImgs
      ? [
          ...(injectedImgs ?? injected.map(() => [])),
          ...(existingQueuedImgs ?? existingQueue.map(() => [])),
        ]
      : undefined;
  const injectedAtts = t.injectedAttachments;
  const existingQueuedAtts = t.queuedAttachments;
  const nextQueuedAttachments =
    injectedAtts?.some((atts) => atts.length > 0) || existingQueuedAtts
      ? [
          ...(injectedAtts ?? injected.map((_, i) => imagesToAttachments(injectedImgs?.[i] ?? []))),
          ...(existingQueuedAtts ?? existingQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
        ]
      : undefined;
  return {
    ...t,
    queueHold: "uncertain",
    queuedPrompts: [...injected, ...existingQueue],
    queuedIds: [
      ...injected.map(() => nextQueuedPromptId()),
      ...ensureAlignedQueueIds(existingQueue, t.queuedIds),
    ],
    queuedImages: nextQueuedImages,
    queuedAttachments: nextQueuedAttachments,
    injectedPrompts: [],
    injectedIds: undefined,
    injectedImages: undefined,
    injectedAttachments: undefined,
  };
}

function normalizePromptMatch(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function restoreInjectedFields(t: TabState): TabState {
  if (t.injectedPrompts.length === 0) return t;
  const injectedImgs = t.injectedImages;
  const existingQueuedImgs = t.task?.queuedImages;
  const nextQueuedImages =
    injectedImgs?.some((imgs) => imgs.length > 0) || existingQueuedImgs
      ? [
          ...(injectedImgs ?? t.injectedPrompts.map(() => [])),
          ...(existingQueuedImgs ?? t.queuedPrompts.map(() => [])),
        ]
      : undefined;
  const injectedAtts = t.injectedAttachments;
  const existingQueuedAtts = t.task?.queuedAttachments;
  const nextQueuedAttachments =
    injectedAtts?.some((atts) => atts.length > 0) || existingQueuedAtts
      ? [
          ...(injectedAtts ?? t.injectedPrompts.map((_, i) => imagesToAttachments(injectedImgs?.[i] ?? []))),
          ...(existingQueuedAtts ?? t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
        ]
      : undefined;
  return {
    ...t,
    queueHold: "uncertain",
    queuedPrompts: [...t.injectedPrompts, ...t.queuedPrompts],
    injectedPrompts: [],
    injectedIds: undefined,
    injectedImages: undefined,
    injectedAttachments: undefined,
    ...(nextQueuedImages || nextQueuedAttachments
      ? {
          task: {
            ...t.task,
            ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
            ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
          },
        }
      : {}),
  };
}

function restoreInjectedPromptsToQueue(tabId: string) {
  useApp.setState((current) => withTab(current, tabId, restoreInjectedFields));
}

const subagentSyncInFlight = new Map<string, Promise<void>>();
const subagentSyncPendingResync = new Set<string>();

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  if (document.visibilityState === "visible") {
    requestAnimationFrame(flushEvents);
  } else {
    setTimeout(flushEvents, 16);
  }
}

function isArchived(archivedIds: string[], tabId: string, sessionId?: string) {
  return archivedIds.includes(tabId) || (!!sessionId && archivedIds.includes(sessionId));
}

function flushEvents() {
  const batch = eventQueue;
  eventQueue = [];
  flushScheduled = false;
  if (batch.length === 0) return;
  const now = Date.now();
  let authOk = false;
  let shouldRefreshSessions = false;
  let shouldRefreshAcpSessions = false;
  const completed: CompletedTask[] = [];
  const queuedToSend: {
    tabId: string;
    prompt: string;
    images?: UserImage[];
    attachments?: AttachmentItem[];
    operation?: string | null;
  }[] = [];
  const sideQueuedToSend: {
    mainId: string;
    threadId: string;
    prompt: string;
    images?: UserImage[];
    attachments?: AttachmentItem[];
  }[] = [];
  const sideReady: { harness: HarnessId; tabId: string; id: string; orphan: boolean }[] = [];
  const staleTabsToRecycle: { tabId: string; harness: HarnessId }[] = [];
  const staleSidesToRecycle: { processId: string; harness: HarnessId }[] = [];
  const usageToRefresh = new Set<HarnessId>();
  const sessionsToMigrate: { fromKey: string; toKey: string }[] = [];
  const turnsToFinish: { sessionKey: string; cwd: string }[] = [];
  const subagentsToSync = new Set<string>();
  const usageBatch: UsageBucket[] = [];

  useApp.setState((state) => {
    let tabs = state.tabs;
    let tabsChanged = false;
    let sessions = state.sessions;
    const sideChats = { ...state.sideChats };
    let sideChatsChanged = false;
    let lastInit = state.lastInit;
    let initModelCache = state.initModelCache;
    let initModelCacheChanged = false;
    let harnessCatalog = state.harnessCatalog;
    let catalogChanged = false;
    let harnessUsage = state.harnessUsage;
    let harnessUsageChanged = false;
    const { worktreeSpaces } = state.workspace;

    const recordInit = (response: InitResponse) => {
      lastInit = response;
      if (response.models?.length) {
        const sourceKey = claudeModelCacheKey(state.provider, state.guardEnabled);
        initModelCache = {
          ...initModelCache,
          [sourceKey]: {
            fingerprint: providerConfigFingerprint(state.provider),
            models: response.models,
            updatedAtMs: now,
          },
        };
        initModelCacheChanged = true;
      }
    };

    const recordAcpCatalog = (harness: HarnessId, cwd: string, acp: NonNullable<ChatState["acp"]>) => {
      const previous = getHarnessCatalogEntry(harnessCatalog, harness, cwd);
      const model = findAcpConfigOption(acp.configOptions, "model");
      const thought = findAcpConfigOption(acp.configOptions, "thought_level");
      const next: HarnessCatalogEntry = { configOptions: [], updatedAtMs: now, ...previous };
      if (model?.currentValue && thought?.options.length) {
        next.thoughtLevelsByModel = { ...next.thoughtLevelsByModel,
          [model.currentValue]: sortThoughtLevels(thought.options.map((item) => item.value)),
        };
      }
      if (usesDiscoveredCatalog(harness)) {
        next.configOptions = discoveredCatalogOptions(harness, {
          models: next.modelCapabilities ?? model?.options.map(({ value, name }) => ({ id: value, name, thoughtLevels: [] })) ?? [],
          defaultModel: next.defaultModel,
        }, next, acp.configOptions);
      } else {
        const incoming = harness === "antigravity" ? acp.configOptions.map((option) =>
          option === findAcpConfigOption(acp.configOptions, "mode") ? { ...option, currentValue: "" } : option,
        ) : acp.configOptions;
        next.configOptions = harness === "codex" && next.modelCapabilities ? codexOptions(next.modelCapabilities)
          : mergeCatalogAcpOptions({
              incoming,
              previous: next.configOptions,
              capabilities: next.modelCapabilities,
              preferredModel: state.acpDefaults[harness]?.model,
              preferredThought: state.acpDefaults[harness]?.thought_level,
            });
        if (!previous?.modelCapabilities && acp.agentVersion) next.agentVersion = acp.agentVersion;
      }
      harnessCatalog = withHarnessCatalogEntry(harnessCatalog, harness, cwd, next);
      catalogChanged = true;
    };

    for (const { tabId, event } of batch) {
      if (isEphemeralProcessId(tabId)) continue;
      if (event.kind === "cli") {
        const parsedLimits = parseRateLimitEvent(event.value, now);
        if (parsedLimits.length > 0) {
          // A pushed event covers only some windows, so it never counts as a full refresh.
          const keys = new Set(parsedLimits.map((win) => win.key));
          const known = harnessUsage.claude;
          harnessUsage = { ...harnessUsage, claude: {
            fetchedAtMs: 0, ...known,
            windows: [...(known?.windows ?? []).filter((win) => !keys.has(win.key)), ...parsedLimits]
              .sort((a, b) => quotaOrder(a.key) - quotaOrder(b.key)),
          } };
          harnessUsageChanged = true;
        }
      }

      const parsedSide = parseSideChatProcessId(tabId);
      if (parsedSide) {
        const { mainId, threadId } = parsedSide;
        const panel = sideChats[mainId];
        const threadIdx = panel?.threads.findIndex((t) => t.id === threadId) ?? -1;
        if (event.kind === "acp_ready") {
          const thread = threadIdx < 0 ? undefined : panel?.threads[threadIdx];
          const harness = thread?.chat.harness ?? tabs[mainId]?.harness;
          if (harness && harness !== "codex" && event.agentName !== "Codex" && (thread?.live || thread?.acpSessionId !== event.sessionId)) {
            sideReady.push({ harness, tabId, id: event.sessionId, orphan: !thread?.live });
          }
        }
        if (!panel || threadIdx < 0) continue;
        if (event.kind === "init") recordInit(event.response);
        if (event.kind === "cli" && event.value.type === "result" && event.value.is_error !== true) authOk = true;
        const thread = panel.threads[threadIdx];
        if (!thread.live) continue;
        if (isTurnEnd(event)) usageToRefresh.add(thread.chat.harness);
        const nextThreads = panel.threads.slice();
        let chat = reduceChat(thread.chat, event, now);
        if (!thread.authStale && chat.acp && isAcpCatalogObservation(event)) {
          recordAcpCatalog(thread.chat.harness, tabs[mainId]?.cwd ?? thread.chat.cwd ?? "", chat.acp);
        }
        collectUsage(usageBatch, thread.chat, chat, event, now, tabs[mainId]?.cwd, worktreeSpaces);
        if (event.kind === "acp_ready" && thread.acpWaitingPrompt) chat = { ...chat, status: "running" };
        const deniedToolIds = thread.deniedToolIds ?? [];
        if (event.kind === "acp_update" && event.update && typeof event.update === "object" &&
          "toolCallId" in event.update && typeof event.update.toolCallId === "string" &&
          deniedToolIds.includes(event.update.toolCallId)) {
          chat = reduceChat(chat, { kind: "local_denied", toolUseId: event.update.toolCallId }, now);
        }
        const sideLastItem = chat.items[chat.items.length - 1];
        const isSideAcpEnd =
          event.kind === "acp_turn_end" || (event.kind === "acp_error" && event.during === "prompt");
        const sideCliTurnFinished =
          event.kind === "cli" && event.value.type === "result" && chat.status === "idle";
        const sideEnded = sideCliTurnFinished || isSideAcpEnd;
        const sideTurnEnd = isSideAcpEnd
          ? ([...chat.items].reverse().find((item) => item.kind === "turn_end") ?? null)
          : sideLastItem?.kind === "turn_end"
            ? sideLastItem
            : null;
        const sideStopped = sideEnded && (sideTurnEnd?.interrupted || thread.chat.interruptRequested);
        const sideCwd = tabs[mainId]?.cwd ?? thread.chat.cwd ?? "";
        const prevQueuedPrompts = thread.queuedPrompts ?? [];
        const queueBlocked = thread.queueHold || missingQueueImage(thread.queuedAttachments?.[0]) ||
          isEditingQueuedItem(tabId, thread.queuedIds);
        const prevInjectedPrompts = thread.injectedPrompts ?? [];
        let nextQueuedPrompts = prevQueuedPrompts;
        let nextInjectedPrompts = prevInjectedPrompts;
        let nextInjectedIds = thread.injectedIds;
        let nextInjectedImages = thread.injectedImages;
        let nextInjectedAttachments = thread.injectedAttachments;
        let restoredInjectedImages: UserImage[][] | undefined;
        let restoredInjectedAttachments: AttachmentItem[][] | undefined;
        const appendedSideUser =
          chat.items.length > thread.chat.items.length && sideLastItem?.kind === "user"
            ? sideLastItem
            : null;
        if (appendedSideUser && nextInjectedPrompts.length > 0) {
          const target = normalizePromptMatch(appendedSideUser.text);
          const idx = nextInjectedPrompts.findIndex((p, i) => {
            if (normalizePromptMatch(p) === target) return true;
            const atts = nextInjectedAttachments?.[i];
            if (!atts?.length) return false;
            return (
              normalizePromptMatch(serializeQueuedPrompt(p, atts, nextInjectedImages?.[i], sideCwd).text) === target
            );
          });
          if (idx >= 0) {
            nextInjectedPrompts = [
              ...nextInjectedPrompts.slice(0, idx),
              ...nextInjectedPrompts.slice(idx + 1),
            ];
            nextInjectedIds = nextInjectedIds?.filter((_, i) => i !== idx);
            if (nextInjectedImages) {
              nextInjectedImages = [
                ...nextInjectedImages.slice(0, idx),
                ...nextInjectedImages.slice(idx + 1),
              ];
            }
            if (nextInjectedAttachments) {
              nextInjectedAttachments = [
                ...nextInjectedAttachments.slice(0, idx),
                ...nextInjectedAttachments.slice(idx + 1),
              ];
            }
          } else if (event.kind === "cli" && event.value.isReplay === true) {
            nextInjectedPrompts = nextInjectedPrompts.slice(1);
            nextInjectedIds = nextInjectedIds?.slice(1);
            if (nextInjectedImages) nextInjectedImages = nextInjectedImages.slice(1);
            if (nextInjectedAttachments) nextInjectedAttachments = nextInjectedAttachments.slice(1);
          }
        }
        const mainTabForSide = tabs[mainId];
        if (
          event.kind === "acp_ready" &&
          !thread.acpWaitingPrompt &&
          isAcp(thread.chat.harness) &&
          chat.status === "idle" &&
          chat.pending.length === 0 &&
          !thread.switchingPermission &&
          nextInjectedPrompts.length === 0 &&
          nextQueuedPrompts.length > 0 && !queueBlocked &&
          mainTabForSide &&
          canLaunchTab(state, mainTabForSide)
        ) {
          const [nextPrompt, ...restQueue] = nextQueuedPrompts;
          nextQueuedPrompts = restQueue;
          sideQueuedToSend.push({
            mainId,
            threadId,
            prompt: nextPrompt,
            images: thread.queuedImages?.[0],
            attachments: thread.queuedAttachments?.[0],
          });
        }
        if (sideEnded) {
          if (sideStopped || sideTurnEnd?.isError) {
            nextInjectedPrompts = [];
            nextInjectedImages = undefined;
            nextInjectedAttachments = undefined;
          } else if (
            nextInjectedPrompts.length === 0 &&
            nextQueuedPrompts.length > 0 && !queueBlocked &&
            (isSideAcpEnd || thread.chat.pending.length === 0) &&
            chat.pending.length === 0 &&
            !thread.switchingPermission &&
            mainTabForSide &&
            canLaunchTab(state, mainTabForSide)
          ) {
            const [nextPrompt, ...restQueue] = nextQueuedPrompts;
            nextQueuedPrompts = restQueue;
            sideQueuedToSend.push({
              mainId,
              threadId,
              prompt: nextPrompt,
              images: thread.queuedImages?.[0],
              attachments: thread.queuedAttachments?.[0],
            });
          }
        }
        if (event.kind === "exit" && nextInjectedPrompts.length > 0) {
          nextQueuedPrompts = [...nextInjectedPrompts, ...nextQueuedPrompts];
          restoredInjectedImages = nextInjectedImages;
          restoredInjectedAttachments = nextInjectedAttachments;
          nextInjectedPrompts = [];
          nextInjectedImages = undefined;
          nextInjectedAttachments = undefined;
        }
        const poppedSideQueue = nextQueuedPrompts.length < prevQueuedPrompts.length;
        const prependedSideQueue = nextQueuedPrompts.length > prevQueuedPrompts.length;
        const nextSideQueuedImages = poppedSideQueue
          ? thread.queuedImages?.slice(1)
          : prependedSideQueue && (restoredInjectedImages?.some((imgs) => imgs.length > 0) || thread.queuedImages)
            ? [
                ...(restoredInjectedImages ?? prevInjectedPrompts.map(() => [])),
                ...(thread.queuedImages ?? prevQueuedPrompts.map(() => [])),
              ]
            : thread.queuedImages;
        const nextSideQueuedAttachments = poppedSideQueue
          ? thread.queuedAttachments?.slice(1)
          : prependedSideQueue &&
              (restoredInjectedAttachments?.some((atts) => atts.length > 0) || thread.queuedAttachments)
            ? [
                ...(restoredInjectedAttachments ??
                  prevInjectedPrompts.map((_, i) => imagesToAttachments(restoredInjectedImages?.[i] ?? []))),
                ...(thread.queuedAttachments ??
                  prevQueuedPrompts.map((_, i) => resolveSideQueuedItemAttachments(thread, i))),
              ]
            : thread.queuedAttachments;
        const nextSideQueuedIds = poppedSideQueue
          ? ensureAlignedQueueIds(prevQueuedPrompts, thread.queuedIds).slice(1)
          : prependedSideQueue
            ? [
                ...prevInjectedPrompts.map(() => nextQueuedPromptId()),
                ...ensureAlignedQueueIds(prevQueuedPrompts, thread.queuedIds),
              ]
            : thread.queuedIds;
        const recycleSide =
          sideEnded &&
          Boolean(thread.authStale) &&
          thread.live &&
          chat.status === "idle" &&
          chat.pending.length === 0 &&
          nextInjectedPrompts.length === 0;
        if (recycleSide) {
          staleSidesToRecycle.push({ processId: tabId, harness: thread.chat.harness });
        }
        nextThreads[threadIdx] = normalizeSideThreadQueuedIds({
          ...thread,
          chat,
          deniedToolIds,
          queueHold: prependedSideQueue ? "uncertain" : thread.queueHold,
          queuedPrompts: nextQueuedPrompts,
          queuedIds: nextSideQueuedIds,
          queuedImages: nextSideQueuedImages,
          queuedAttachments: nextSideQueuedAttachments,
          injectedPrompts: nextInjectedPrompts,
          injectedIds: nextInjectedPrompts.length ? nextInjectedIds : undefined,
          injectedImages: nextInjectedImages?.length ? nextInjectedImages : undefined,
          injectedAttachments: nextInjectedAttachments?.length ? nextInjectedAttachments : undefined,
          ...(event.kind === "acp_ready" && thread.chat.harness !== "codex" ? { acpSessionId: event.sessionId } : {}),
          ...(event.kind === "acp_ready" ? { acpReady: true, acpWaitingPrompt: false } : {}),
          ...(recycleSide ? { acpReady: false, authStale: false } : {}),
          ...(event.kind === "exit" ? { authStale: false } : {}),
          live: event.kind === "exit" || recycleSide ? false : thread.live,
        });
        sideChats[mainId] = { ...panel, threads: nextThreads };
        sideChatsChanged = true;
        continue;
      }

      const tab = tabs[tabId];
      if (!tab) continue;
      if (cancelledMainProcesses.has(tabId)) continue;
      const startFailed = event.kind === "acp_error" && event.during === "start";
      if (event.kind === "init" || event.kind === "acp_ready" || event.kind === "exit" || startFailed) mainStarting.delete(tabId);
      if (event.kind === "init") recordInit(event.response);
      let chat = reduceChat(tab.chat, event.kind === "acp_ready" && isPluginId(tab.harness)
        ? { ...event, sessionId: sessionKeyFor(tab.harness, event.sessionId) } : event, now);
      // The ready notification may beat the start command's return, including
      // on an image-only send. The original send still owns the next prompt.
      if (event.kind === "acp_ready" && chat.status === "idle" && preparingMainPrompts.has(tabId)) {
        chat = { ...chat, status: "starting" };
      }
      collectUsage(usageBatch, tab.chat, chat, event, now, tab.cwd, worktreeSpaces);
      if (tab.harness === "codex" && event.kind === "acp_ready") {
        try { linkCodex([event.sessionId]); } catch {
          queueMicrotask(() => useApp.getState().showToast(msg("无法保存 Codex 会话关联"), "error"));
        }
      }
      if (tab.harness === "kimi" && event.kind === "acp_ready") {
        if (!linkKimi([event.sessionId])) {
          queueMicrotask(() => useApp.getState().showToast(msg("无法保存 Kimi Code 会话关联"), "error"));
        }
      }
      if (event.kind === "acp_ready" && chat.sessionId && (tab.harness === "codex" || hasCapability(tab.harness, "chat.subagents"))) {
        subagentsToSync.add(tabId);
      }
      if (event.kind === "acp_update") {
        const upd = event.update as {
          sessionUpdate?: unknown;
          sessionId?: unknown;
          subagentId?: unknown;
          name?: unknown;
          title?: unknown;
        } | null;
        if (tab.harness === "codex" && upd?.sessionUpdate === "session_info_update") {
          const id = tab.chat.sessionId;
          if (!id || id !== upd.sessionId || typeof upd.title !== "string") continue;
          const title = upd.title;
          sessions = sessions.map(s => s.harness === "codex" && s.id === id ? { ...s, title, customTitle: true } : s);
          // A local rename can happen before the native title arrives.
          if (state.workspace.sessionAliases[id] || state.workspace.sessionAliases[tabId]) continue;
        }
        if (upd?.sessionUpdate === "subagent_update" && typeof upd.subagentId === "string" && !tab.chat.subagents?.[upd.subagentId]) {
          subagentsToSync.add(tabId);
        }
        const subagentTool = [upd?.name, upd?.title].some(
          (value) => typeof value === "string" && /\b(?:swarm|invoke_subagent|send_message)\b/i.test(value),
        );
        if (
          tab.harness === "antigravity" &&
          !tab.chat.acp?.replay &&
          (chat.subagents !== tab.chat.subagents || subagentTool)
        ) {
          subagentsToSync.add(tabId);
        }
      }
      if (!tab.chat.sessionId && chat.sessionId) {
        sessionsToMigrate.push({ fromKey: tabId, toKey: chat.sessionId });
      }
      const lastItem = chat.items[chat.items.length - 1];
      const isAcpEnd = event.kind === "acp_turn_end" || (event.kind === "acp_error" && event.during === "prompt");
      const cliTurnFinished =
        event.kind === "cli" && event.value.type === "result" && chat.status === "idle";
      const turnEnd = isAcpEnd
        ? [...chat.items].reverse().find((item) => item.kind === "turn_end") ?? null
        : lastItem?.kind === "turn_end" ? lastItem : null;
      if (!tab.authStale && chat.acp && isAcpCatalogObservation(event)) {
        recordAcpCatalog(tab.harness, tab.cwd, chat.acp);
      }
      const ended = cliTurnFinished || isAcpEnd;
      // A complete turn can arrive before the IPC call acknowledging its
      // prompt. A late rejection must not replay it or affect the next turn.
      if (ended && tab.sending && tab.chat.status === "running") preparingMainPrompts.delete(tabId);
      const stopped = ended && (turnEnd?.interrupted || tab.chat.interruptRequested);
      const unexpectedInterruption = ended && turnEnd?.interrupted && !tab.chat.interruptRequested && !tab.task?.paused;
      const archived = isArchived(state.workspace.archivedIds, tabId, chat.sessionId);
      const unseen = ended && (state.tasksOpen || tabId !== state.activeTabId || document.hasFocus?.() === false)
        && !archived;
      let task = trackTask(tab,chat,now,ended ? turnEnd : null,unseen,ended ? resolveLatestRealUserTurn(chat.items).turnIndex : 0);
      let nextUnread = tab.unread;
      let nextLastError = tab.lastError;
      let nextLastQuotaOrAuthError = tab.lastQuotaOrAuthError ?? false;
      if (cliTurnFinished || isAcpEnd) {
        if (tab.cwd) {
          turnsToFinish.push({ sessionKey: chat.sessionId || tabId, cwd: tab.cwd });
        }
        if (chat.sessionId && Object.keys(chat.subagents ?? {}).length > 0 && hasCapability(tab.harness, "chat.subagents")) {
          subagentsToSync.add(tabId);
        }
        if (isAcpEnd && tab.harness === "codex" && chat.sessionId) void refreshCodexSessions([chat.sessionId]);
        else if (isAcpEnd) shouldRefreshAcpSessions = true;
        else shouldRefreshSessions = true;
        const isError = Boolean(turnEnd?.isError);
        if (!isAcpEnd && !isError && !turnEnd?.interrupted) authOk = true;
        nextLastError = !archived && ((isError && !stopped) || !!unexpectedInterruption);
        nextLastQuotaOrAuthError =
          Boolean(chat.authRequired) ||
          (isError && isQuotaOrAuthFailureText(turnEnd?.text)) ||
          (event.kind === "acp_error" &&
            (event.authRequired || isQuotaOrAuthFailureText(event.message)));
        if (archived && isError) task = { ...task, error: undefined, failedAt: undefined };
        if (!archived && unexpectedInterruption) task=failure(tab,msg("执行意外中断"),now);
        let syncedUsageFromReply = false;
        if (event.kind === "acp_turn_end" && tab.harness === "antigravity" && !stopped && !isError) {
          const usageReply = extractLatestUsageTurnReply(chat.items);
          if (usageReply) {
            const parsed = parseAcpUsageMarkdown(usageReply);
            if (parsed.contextUsage) {
              chat = {
                ...chat,
                contextUsage: {
                  inputTokens: parsed.contextUsage.used,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 0,
                  contextWindow: parsed.contextUsage.size,
                },
              };
            }
            if (parsed.sessionUsage) {
              const prevTotal =
                chat.sessionUsage.inputTokens +
                chat.sessionUsage.cacheTokens +
                chat.sessionUsage.outputTokens;
              if (parsed.sessionUsage.totalTokens > prevTotal) {
                chat = {
                  ...chat,
                  sessionUsage: {
                    ...chat.sessionUsage,
                    inputTokens: parsed.sessionUsage.inputTokens,
                    cacheTokens: parsed.sessionUsage.cacheTokens,
                    outputTokens: parsed.sessionUsage.outputTokens,
                    turns: Math.max(chat.sessionUsage.turns, 1),
                  },
                };
              }
            }
            if (parsed.usage) {
              const infoGroups = harnessUsageToInfoGroups(parsed.usage);
              harnessUsage = {
                ...harnessUsage,
                [tab.harness]: {
                  windows: harnessUsageToWindows(tab.harness, parsed.usage, now),
                  ...(infoGroups.length ? { infoGroups } : {}),
                  fetchedAtMs: now,
                },
              };
              harnessUsageChanged = true;
              syncedUsageFromReply = true;
            }
          }
        }
        if (!syncedUsageFromReply && isTurnEnd(event)) usageToRefresh.add(tab.harness);
        if (!stopped && !isError) nextUnread = unseen;
      }
      if (event.kind === "acp_error" && event.during === "start" && !tab.chat.interruptRequested) {
        if (!archived) {
          task = failure(tab,event.message,now);
          nextLastError = true;
        }
        if (event.authRequired || isQuotaOrAuthFailureText(event.message)) {
          nextLastQuotaOrAuthError = true;
        }
        if (isPluginId(tab.harness)) {
          queueMicrotask(() => useApp.getState().showToast(harnessLabel(tab.harness) + msg(" 启动失败 · ") + event.message, "warn"));
        }
      }
      if (event.kind === "exit" && tab.live && !tab.chat.interruptRequested && !tab.lastError &&
          (tab.chat.status === "running" || tab.chat.status === "starting" || tab.chat.pending.length || (event.code !== 0 && event.code !== null))) {
        const exitNotice = lastItem?.kind === "notice" && lastItem !== tab.chat.items.at(-1) ? lastItem : null;
        if (!exitNotice) {
          chat = reduceChat(chat, { kind: "local_notice", level: "error", text: msg("进程意外退出") }, now);
        }
        if (!archived) {
          task = failure(tab, exitNotice ? exitNotice.text + (exitNotice.detail ? " · "+exitNotice.detail.slice(-400) : "") : msg("进程意外退出"),now);
          nextLastError = true;
        }
      }
      if (event.kind === "exit" && tab.harness === "antigravity") shouldRefreshAcpSessions = true;
      let nextQueuedPrompts = tab.queuedPrompts;
      const queueBlocked = tab.queueHold || missingQueueImage(tab.task?.queuedAttachments?.[0]) ||
        isEditingQueuedItem(tabId, tab.task?.queuedIds);
      let nextInjectedPrompts = tab.injectedPrompts;
      let nextInjectedIds = tab.injectedIds;
      let nextInjectedImages = tab.injectedImages;
      let nextInjectedAttachments = tab.injectedAttachments;
      let restoredInjectedImages: UserImage[][] | undefined;
      let restoredInjectedAttachments: AttachmentItem[][] | undefined;
      const appendedUser =
        chat.items.length > tab.chat.items.length && lastItem?.kind === "user"
          ? lastItem
          : null;
      if (appendedUser && nextInjectedPrompts.length > 0) {
        const target = normalizePromptMatch(appendedUser.text);
        const idx = nextInjectedPrompts.findIndex((p, i) => {
          if (normalizePromptMatch(p) === target) return true;
          const atts = nextInjectedAttachments?.[i];
          if (!atts?.length) return false;
          return (
            normalizePromptMatch(serializeQueuedPrompt(p, atts, nextInjectedImages?.[i], tab.cwd).text) === target
          );
        });
        if (idx >= 0) {
          nextInjectedPrompts = [
            ...nextInjectedPrompts.slice(0, idx),
            ...nextInjectedPrompts.slice(idx + 1),
          ];
          nextInjectedIds = nextInjectedIds?.filter((_, i) => i !== idx);
          if (nextInjectedImages) {
            nextInjectedImages = [
              ...nextInjectedImages.slice(0, idx),
              ...nextInjectedImages.slice(idx + 1),
            ];
          }
          if (nextInjectedAttachments) {
            nextInjectedAttachments = [
              ...nextInjectedAttachments.slice(0, idx),
              ...nextInjectedAttachments.slice(idx + 1),
            ];
          }
        } else if (event.kind === "cli" && event.value.isReplay === true) {
          nextInjectedPrompts = nextInjectedPrompts.slice(1);
          nextInjectedIds = nextInjectedIds?.slice(1);
          if (nextInjectedImages) nextInjectedImages = nextInjectedImages.slice(1);
          if (nextInjectedAttachments) nextInjectedAttachments = nextInjectedAttachments.slice(1);
        }
      }
      if (event.kind === "acp_ready" && !tab.task?.paused && !tab.startingPrompt && isAcp(tab.harness) && chat.status === "idle" && chat.pending.length === 0 &&
        nextInjectedPrompts.length === 0 && nextQueuedPrompts.length > 0 && !queueBlocked) {
        const [nextPrompt, ...restQueue] = nextQueuedPrompts;
        nextQueuedPrompts = restQueue;
        queuedToSend.push({
          tabId,
          prompt: nextPrompt,
          images: tab.task?.queuedImages?.[0],
          attachments: tab.task?.queuedAttachments?.[0],
          operation: tab.task?.routerQueue?.[0],
        });
      }
      if (cliTurnFinished || isAcpEnd) {
        if (stopped || turnEnd?.isError) {
          nextInjectedPrompts = [];
          nextInjectedImages = undefined;
          nextInjectedAttachments = undefined;
        } else if (
          nextInjectedPrompts.length === 0 &&
          tab.queuedPrompts.length > 0 && !queueBlocked &&
          (isAcpEnd || tab.chat.pending.length === 0) &&
          chat.pending.length === 0 &&
          canLaunchTab(state, tab)
        ) {
          const [nextPrompt, ...restQueue] = tab.queuedPrompts;
          nextQueuedPrompts = restQueue;
          queuedToSend.push({
            tabId,
            prompt: nextPrompt,
            images: tab.task?.queuedImages?.[0],
            attachments: tab.task?.queuedAttachments?.[0],
            operation: tab.task?.routerQueue?.[0],
          });
        }
      }
      if (event.kind === "exit" && nextInjectedPrompts.length > 0) {
        nextQueuedPrompts = [...nextInjectedPrompts, ...nextQueuedPrompts];
        restoredInjectedImages = nextInjectedImages;
        restoredInjectedAttachments = nextInjectedAttachments;
        nextInjectedPrompts = [];
        nextInjectedImages = undefined;
        nextInjectedAttachments = undefined;
      }
      if (!tabsChanged) tabs = { ...state.tabs };
      const poppedQueue = nextQueuedPrompts.length < tab.queuedPrompts.length;
      const prependedQueue = nextQueuedPrompts.length > tab.queuedPrompts.length;
      const nextQueuedImages = poppedQueue
        ? task?.queuedImages?.slice(1)
        : prependedQueue && (restoredInjectedImages?.some((imgs) => imgs.length > 0) || task?.queuedImages)
          ? [
              ...(restoredInjectedImages ?? tab.injectedPrompts.map(() => [])),
              ...(task?.queuedImages ?? tab.queuedPrompts.map(() => [])),
            ]
          : task?.queuedImages;
      const nextQueuedAttachments = poppedQueue
        ? task?.queuedAttachments?.slice(1)
        : prependedQueue && (restoredInjectedAttachments?.some((atts) => atts.length > 0) || task?.queuedAttachments)
          ? [
              ...(restoredInjectedAttachments ??
                tab.injectedPrompts.map((_, i) => imagesToAttachments(restoredInjectedImages?.[i] ?? []))),
              ...(task?.queuedAttachments ??
                tab.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(task, i))),
            ]
          : task?.queuedAttachments;
      const nextQueuedIds = poppedQueue
        ? ensureAlignedQueueIds(tab.queuedPrompts, task?.queuedIds).slice(1)
        : prependedQueue
          ? [
              ...tab.injectedPrompts.map(() => nextQueuedPromptId()),
              ...ensureAlignedQueueIds(tab.queuedPrompts, task?.queuedIds),
            ]
          : undefined;
      const recycleStaleTab =
        (cliTurnFinished || isAcpEnd) &&
        Boolean(tab.authStale) &&
        tab.live &&
        chat.status === "idle" &&
        chat.pending.length === 0 &&
        nextInjectedPrompts.length === 0;
      if (recycleStaleTab) {
        staleTabsToRecycle.push({ tabId, harness: tab.harness });
      }
      const fastModeFromEvent =
        event.kind === "init" && typeof event.response.fast_mode_state === "string" && !tab.fastModeTouched
          ? event.response.fast_mode_state === "on"
          : event.kind === "cli" &&
              event.value.type === "system" &&
              event.value.subtype === "status" &&
              typeof event.value.fast_mode_state === "string"
            ? event.value.fast_mode_state === "on"
            : undefined;
      tabs[tabId] = {
        ...tab,
        chat,
        ...(fastModeFromEvent !== undefined ? { fastMode: fastModeFromEvent } : {}),
        ...(chat.acp?.title && chat.acp.title !== tab.chat.acp?.title ? { title: chat.acp.title } : {}),
        queueHold: prependedQueue ? "uncertain" : tab.queueHold,
        queuedPrompts: nextQueuedPrompts,
        injectedPrompts: nextInjectedPrompts,
        injectedIds: nextInjectedPrompts.length ? nextInjectedIds : undefined,
        injectedImages: nextInjectedImages?.length ? nextInjectedImages : undefined,
        injectedAttachments: nextInjectedAttachments?.length ? nextInjectedAttachments : undefined,
        live: event.kind === "exit" || startFailed || recycleStaleTab ? false : tab.live,
        ...(ended || startFailed || event.kind === "exit" ? { sending: undefined } : {}),
        ...(event.kind === "acp_ready" || startFailed || event.kind === "exit" ? { restoring: false } : {}),
        ...(startFailed ? { startingPrompt: null } : {}),
        ...(event.kind === "exit" ? { startingPrompt: null, authStale: false } : {}),
        ...(recycleStaleTab ? { authStale: false, lastQuotaOrAuthError: false } : {}),
        task: poppedQueue
          ? {
              ...task,
              queuedAt: task?.queuedAt?.slice(1),
              routerQueue: task?.routerQueue?.slice(1),
              ...(nextQueuedIds ? { queuedIds: nextQueuedIds } : {}),
              ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
              ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
            }
          : prependedQueue
            ? {
                ...task,
                queuedAt: [
                  ...tab.injectedPrompts.map(() => Date.now()),
                  ...(task?.queuedAt ?? tab.queuedPrompts.map(() => Date.now())),
                ],
                ...(task?.routerQueue ? { routerQueue: [...tab.injectedPrompts.map(() => null), ...task.routerQueue] } : {}),
                ...(nextQueuedIds ? { queuedIds: nextQueuedIds } : {}),
                ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
              }
            : task,
        unread: nextUnread,
        lastError: nextLastError,
        lastQuotaOrAuthError: recycleStaleTab ? false : nextLastQuotaOrAuthError,
      };
      if (ended && !stopped && !nextLastError && task?.completed !== tab.task?.completed) {
        const result = task?.completed?.at(-1);
        if (result) completed.push(completedTask(tabs[tabId], result));
      }
      tabsChanged = true;
    }

    if (harnessUsageChanged) saveHarnessUsage(harnessUsage);
    if (initModelCacheChanged) {
      saveInitModelCache(initModelCache);
    }
    if (catalogChanged) saveHarnessCatalog(harnessCatalog);

    return {
      ...(tabsChanged ? { tabs } : {}),
      ...(sessions !== state.sessions ? { sessions } : {}),
      ...(completed.length ? {
        completedTasks: {
          ...state.completedTasks,
          ...Object.fromEntries(completed.map(row => [row.key, row])),
        },
      } : {}),
      ...(sideChatsChanged ? { sideChats } : {}),
      ...(initModelCacheChanged ? { initModelCache } : {}),
      ...(catalogChanged ? { harnessCatalog } : {}),
      ...(harnessUsageChanged ? { harnessUsage } : {}),
      lastInit,
      ...(authOk ? { authLoggedIn: true } : {}),
    };
  });

  if (usageBatch.length) recordUsage(usageBatch);
  for (const row of completed) persistCompletion(row);
  for (const item of sessionsToMigrate) {
    useReviewStore.getState().migrateSessionKey(item.fromKey, item.toKey);
  }
  if (sessionsToMigrate.length > 0) {
    const currentWorkspace = useApp.getState().workspace;
    const migrationMap = new Map(sessionsToMigrate.map((m) => [m.fromKey, m.toKey]));
    if (currentWorkspace.manualOrder.some((k) => migrationMap.has(k))) {
      const seen = new Set<string>();
      const nextManualOrder: string[] = [];
      for (const k of currentWorkspace.manualOrder) {
        const mapped = migrationMap.get(k) ?? k;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          nextManualOrder.push(mapped);
        }
      }
      const nextWorkspace: WorkspaceMeta = { ...currentWorkspace, manualOrder: nextManualOrder };
      saveWorkspaceMeta(nextWorkspace);
      useApp.setState({ workspace: nextWorkspace });
    }
  }
  for (const item of turnsToFinish) {
    void useReviewStore.getState().finishTurnCapture(item);
  }
  if (shouldRefreshSessions) {
    scheduleSessionRefresh();
  }
  if (shouldRefreshAcpSessions) scheduleAcpList();
  for (const item of sideReady) {
    rememberSideSession(item.id, item.harness);
    if (item.orphan && !sideStopFailed.has(item.tabId)) void stopSideProcessAndWait(item.tabId)
      .then((stopped) => stopped ? deleteSideSession(item.harness, item.id) : undefined).catch(() => undefined);
  }
  for (const item of staleTabsToRecycle) {
    void stopProcessForAuthRecycle(item.tabId, item.harness);
  }
  for (const item of staleSidesToRecycle) {
    void stopProcessForAuthRecycle(item.processId, item.harness);
  }
  for (const harness of usageToRefresh) void useApp.getState().refreshHarnessUsage(harness, "background");
  for (const id of subagentsToSync) void useApp.getState().syncTabSubagents(id);
  for (const item of queuedToSend) {
    void sendQueuedPrompt(item.tabId, item.prompt, true, item.operation, item.images, item.attachments);
  }
  for (const item of sideQueuedToSend) {
    void sendQueuedSideChatPrompt(item.mainId, item.threadId, item.prompt, true, item.images, item.attachments);
  }
}

function scheduleSessionRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useApp.getState().refreshSessions();
  }, 400);
}

function newTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function makeAttachmentId(prefix = "att"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function projectNameOf(cwd: string): string {
  const name = cwd.split("/").filter(Boolean).pop();
  return name ?? DEFAULT_PATH_NAME;
}

export function defaultNewChatModelAndEffort(state: {
  lastInit: InitResponse | null;
  initModelCache: Record<string, CachedModelInit>;
  provider: ProviderState | null;
  guardEnabled?: boolean | null;
  settings: Settings;
  recentModelPrefs: Record<string, RecentModelPref>;
}): { model: string | null; effort: string | null } {
  const models = resolveCatalogModels({
    lastInit: state.lastInit,
    initModelCache: state.initModelCache,
    provider: state.provider,
    guardEnabled: state.guardEnabled,
  });
  return resolveNewChatModelAndEffort({
    settings: state.settings,
    recentModelPrefs: state.recentModelPrefs,
    provider: state.provider,
    models,
  });
}

function syncSingleUntouchedTab(
  tab: TabState,
  model: string | null,
  effort: string | null,
  forceResetTouched: boolean,
): TabState | null {
  if (!isUntouchedNewChat(tab)) return null;
  if (!forceResetTouched && (tab.modelTouched || tab.effortTouched)) return null;
  if (
    tab.model !== model ||
    tab.effort !== effort ||
    (forceResetTouched && (tab.modelTouched || tab.effortTouched))
  ) {
    return {
      ...tab,
      model,
      effort,
      modelTouched: false,
      effortTouched: false,
    };
  }
  return null;
}

function clearClaudeTabInit(
  tabs: Record<string, TabState>,
  onlyNonLive: boolean,
): Record<string, TabState> | null {
  let changed = false;
  const next: Record<string, TabState> = {};
  for (const [id, tab] of Object.entries(tabs)) {
    if (tab.harness === "claude" && tab.chat.init && (!onlyNonLive || !tab.live)) {
      next[id] = { ...tab, chat: { ...tab.chat, init: undefined } };
      changed = true;
    } else {
      next[id] = tab;
    }
  }
  return changed ? next : null;
}

function pruneInitModelCacheEntry(
  cache: Record<string, CachedModelInit>,
  sourceKey: string,
  expectedFingerprint: string | null,
): Record<string, CachedModelInit> | null {
  const existing = cache[sourceKey];
  if (!existing) return null;
  if (expectedFingerprint !== null && existing.fingerprint === expectedFingerprint) return null;
  const next = { ...cache };
  delete next[sourceKey];
  return next;
}

function syncUntouchedTabsForProvider(
  state: AppState,
  provider: ProviderState | null,
  lastInit: InitResponse | null,
  forceResetTouched: boolean,
): { tabs?: Record<string, TabState>; welcomeTab?: TabState } {
  const { model, effort } = defaultNewChatModelAndEffort({
    lastInit,
    initModelCache: state.initModelCache,
    provider,
    guardEnabled: state.guardEnabled,
    settings: state.settings,
    recentModelPrefs: state.recentModelPrefs,
  });
  let tabsChanged = false;
  const nextTabs: Record<string, TabState> = { ...state.tabs };
  for (const [id, tab] of Object.entries(state.tabs)) {
    const updated = syncSingleUntouchedTab(tab, model, effort, forceResetTouched);
    if (updated) {
      nextTabs[id] = updated;
      tabsChanged = true;
    }
  }
  const nextWelcome = syncSingleUntouchedTab(state.welcomeTab, model, effort, forceResetTouched);
  return {
    ...(tabsChanged ? { tabs: nextTabs } : {}),
    ...(nextWelcome ? { welcomeTab: nextWelcome } : {}),
  };
}

export function isBlankNewChatTab(tab: TabState, hasSideThreads = false): boolean {
  return (
    !tab.live &&
    !tab.chat.sessionId &&
    tab.chat.items.length === 0 &&
    !tab.startingPrompt &&
    tab.chat.status === "idle" &&
    tab.queuedPrompts.length === 0 &&
    tab.injectedPrompts.length === 0 &&
    !hasSideThreads
  );
}

function resolveDefaultWelcomeCwd(
  recentProjects: string[],
  workspace: WorkspaceMeta,
  sessions: SessionSummary[],
): string {
  return recentProjects[0] ?? workspace.managedProjects[0] ??
    sessions.find(session => !workspace.archivedIds.includes(session.id))?.cwd ?? "";
}

function makeTab(
  overrides: Partial<TabState> & Pick<TabState, "id" | "cwd">,
  settings: Settings,
  defaults?: { model: string | null; effort: string | null },
): TabState {
  const mode = overrides.mode ?? settings.defaultMode;
  const harness = overrides.harness ?? (settings.defaultHarness === "recent" ? recentHarness : settings.defaultHarness);
  const now = Date.now();
  const resolvedUpdatedAt = overrides.updatedAt ?? overrides.lastActiveAt ?? now;
  return normalizeTabQueuedIds({
    harness,
    acpConfig: freshAcpConfig(loadAcpDefaults(), harness),
    projectName: projectNameOf(overrides.cwd),
    title: null,
    mode,
    model: defaults ? defaults.model : settings.defaultModel,
    effort: defaults ? defaults.effort : settings.defaultEffort,
    fastMode: overrides.fastMode ?? false,
    modelTouched: false,
    effortTouched: false,
    fastModeTouched: overrides.fastModeTouched ?? false,
    queuedPrompts: [],
    injectedPrompts: [],
    startingPrompt: null,
    live: false,
    lastActiveAt: now,
    draft: "",
    segments: [],
    attachments: [],
    images: [],
    unread: false,
    lastError: false,
    chat: createChatState({
      cwd: overrides.cwd,
      harness,
      cliMode: mode === "bypass" ? "default" : mode,
    }),
    ...overrides,
    updatedAt: resolvedUpdatedAt,
  });
}

function newCommitGenProcessId(): string {
  return `${COMMIT_GEN_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function isEphemeralProcessId(tabId: string): boolean {
  return tabId.startsWith(COMMIT_GEN_PREFIX);
}

function extractFinalAssistantText(chat: ChatState): string {
  for (let i = chat.items.length - 1; i >= 0; i -= 1) {
    const item = chat.items[i];
    if (item.kind !== "assistant") continue;
    const texts = item.blocks
      .filter((block): block is Extract<typeof block, { kind: "text" }> => block.kind === "text")
      .map((block) => block.text)
      .filter((text) => text.trim().length > 0);
    if (texts.length > 0) {
      return texts.join("\n").trim();
    }
  }
  return "";
}

function newSideChatId(): string {
  return `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function sideChatProcessId(mainId: string, threadId: string): string {
  return `${BTW_PREFIX}${mainId}:${threadId}`;
}

function parseSideChatProcessId(tabId: string): { mainId: string; threadId: string } | null {
  if (!tabId.startsWith(BTW_PREFIX) || isEphemeralProcessId(tabId)) return null;
  const rest = tabId.slice(BTW_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { mainId: rest.slice(0, sep), threadId: rest.slice(sep + 1) };
}

function defaultSideChatTitle(index = 1): string {
  return index <= 1 ? "侧边聊天" : `侧边聊天 ${index}`;
}

function isDefaultSideChatTitle(title: string): boolean {
  return title === "侧边聊天" || /^侧边聊天 \d+$/.test(title);
}

function nextSideChatIndex(threads: SideChatThread[]): number {
  const used = new Set(threads.map((t) => t.title));
  if (!used.has("侧边聊天")) return 1;
  let idx = 2;
  while (used.has(`侧边聊天 ${idx}`)) idx += 1;
  return idx;
}

function currentTabPermissions(state: Pick<AppState, "harnessCatalog">, tab: TabState) {
  const catalog = getHarnessCatalogEntry(state.harnessCatalog, tab.harness, tab.cwd);
  const options = resolveEffectiveAcpOptions({
    harness: tab.harness, live: tab.live, liveOptions: tab.chat.acp?.configOptions,
    catalogConfigOptions: catalog?.configOptions, defaultMode: catalog?.defaultMode,
  });
  const modeOption = findAcpConfigOption(tab.chat.acp?.configOptions, "mode")
    ?? findAcpConfigOption(options.options, "mode")
    ?? (tab.harness === "codex" ? codexMode : undefined);
  const modeId = modeOption?.id ?? "mode";
  const turbo = tab.harness === "antigravity" && (tab.live
    ? Boolean(tab.acpSkipPermissions) : tab.acpConfig[modeId] === ACP_TURBO_MODE);
  const liveMode = findAcpConfigOption(tab.chat.acp?.configOptions, "mode");
  const permission = turbo ? ACP_TURBO_MODE
    : tab.live && liveMode?.currentValue ? liveMode.currentValue
    : tab.acpConfig[modeId] ?? tab.acpConfig.mode ?? modeOption?.currentValue;
  const mode = resolveComposerPermissionMode({ mode: tab.mode, live: tab.live, cliMode: tab.chat.cliMode });
  return { harness: tab.harness, mode, modeId, permission };
}

function inheritSideChatPermissions(state: Pick<AppState, "harnessCatalog">, tab: TabState) {
  const { mode, modeId, permission } = currentTabPermissions(state, tab);
  return { mode, acpConfig: permission ? { [modeId]: permission } : {} };
}

export function sideChatPermissionOptions(
  state: Pick<AppState, "harnessCatalog">,
  tab: TabState,
  thread: SideChatThread,
) {
  const inherited = inheritSideChatPermissions(state, tab);
  const catalog = getHarnessCatalogEntry(state.harnessCatalog, tab.harness, tab.cwd);
  const effective = resolveEffectiveAcpOptions({
    harness: tab.harness, live: thread.live, liveOptions: thread.chat.acp?.configOptions,
    catalogConfigOptions: catalog?.configOptions, defaultMode: catalog?.defaultMode,
  });
  const observed = findAcpConfigOption(thread.live ? thread.chat.acp?.configOptions : undefined, "mode")
    ?? findAcpConfigOption(tab.chat.acp?.configOptions, "mode");
  const fallback = findAcpConfigOption(effective.options, "mode")
    ?? (tab.harness === "codex" ? codexMode : undefined);
  const modeOption = observed
    ? { ...observed, options: observed.options.length ? observed.options : fallback?.options ?? [] }
    : fallback;
  const configId = modeOption?.id ?? "mode";
  const config = thread.acpConfig ?? inherited.acpConfig;
  const requested = config[configId] ?? config.mode;
  const turbo = tab.harness === "antigravity" && (thread.live
    ? Boolean(thread.acpSkipPermissions) : requested === ACP_TURBO_MODE);
  const value = turbo ? ACP_TURBO_MODE : thread.live && effective.liveHasMode
    ? modeOption!.currentValue : requested ?? modeOption?.currentValue ?? "";
  const claudeMode = resolveComposerPermissionMode({
    mode: thread.mode ?? inherited.mode, live: thread.live, cliMode: thread.chat.cliMode,
  });
  return { claudeMode, modeOption, configId, value, turbo };
}

export function sideChatOptions(
  state: Pick<AppState, "lastInit" | "initModelCache" | "provider" | "guardEnabled" | "harnessCatalog">,
  tab: TabState,
  thread: SideChatThread,
) {
  const catalog = getHarnessCatalogEntry(state.harnessCatalog, tab.harness, tab.cwd);
  const primary = tab.live || tab.chat.sessionId ? tab.chat.acp?.configOptions : undefined;
  const active = thread.live ? thread.chat.acp?.configOptions : undefined;
  const primaryModel = findAcpConfigOption(primary, "model");
  const primaryThought = findAcpConfigOption(primary, "thought_level");
  const activeModel = findAcpConfigOption(active, "model");
  const activeThought = findAcpConfigOption(active, "thought_level");
  const modelOpt = primaryModel ?? findAcpConfigOption(catalog?.configOptions, "model");
  const thought = primaryThought ?? findAcpConfigOption(catalog?.configOptions, "thought_level");
  const switchModel = hasCapability(tab.harness, "model.switch");
  const sideModel = switchModel ? activeModel ?? modelOpt : undefined;
  const sideThought = activeThought ?? thought;
  const claude = tab.harness === "claude";
  const claudeModels = claude ? resolveCatalogModels({
    tabInit: tab.chat.init, lastInit: state.lastInit, provider: state.provider,
    initModelCache: state.initModelCache, guardEnabled: state.guardEnabled,
  }) : [];
  const models = claude
    ? claudeModels.map(m => ({ value: m.value, name: m.displayName, ...(m.description ? { description: m.description } : {}) }))
    : sideModel?.options ?? [];
  const mainModel = claude ? tab.model ?? "default"
    : primaryModel?.currentValue ?? tab.acpConfig[modelOpt?.id ?? "model"] ?? modelOpt?.currentValue;
  const model = switchModel ? thread.model || activeModel?.currentValue || mainModel : undefined;
  const modelName = models.find(m => m.value === model)?.name;
  const externalCatalog = usesDiscoveredCatalog(tab.harness);
  const reported = activeModel?.currentValue === model ? activeThought
    : primaryModel?.currentValue === model ? primaryThought : undefined;
  const efforts = claude
    ? (claudeModels.find(m => m.value === model)?.supportedEffortLevels ?? []).map(value => ({ value, name: value }))
    : externalCatalog && reported?.options.length ? reported.options
    : resolveAcpThoughtChoices({ modelValue: model, modelName, rawThoughtOption: sideThought,
        modelCapabilities: catalog?.modelCapabilities, thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
        allowRawForUnknownModel: !externalCatalog });
  const mainEffort = claude ? tab.effort : primaryThought?.currentValue
    ?? tab.acpConfig[thought?.id ?? "thought_level"] ?? thought?.currentValue;
  const inheritedEffort = externalCatalog && model !== mainModel ? undefined : mainEffort;
  const autoEffort = inheritedEffort && efforts.some(e => e.value === inheritedEffort) ? inheritedEffort : undefined;
  const requested = thread.effort || (activeModel?.currentValue === model ? activeThought?.currentValue : undefined) || inheritedEffort;
  const effort = requested && efforts.some(e => e.value === requested) ? requested : undefined;
  const primaryFast = findAcpConfigOption(primary, "service_tier");
  const activeFast = findAcpConfigOption(active, "service_tier");
  const catalogFast = findAcpConfigOption(catalog?.configOptions, "service_tier");
  const rawSideFast = activeFast ?? primaryFast ?? catalogFast;
  const claudeSelectedModel = claude ? claudeModels.find(m => m.value === model) : undefined;
  const claudeFastSupported = claude && modelSupportsFastMode(claudeSelectedModel, tab.chat.init ?? state.lastInit);
  const acpFast = !claude
    ? resolveAcpFastState({
        harness: tab.harness,
        live: Boolean(thread.live),
        sameSessionModel: !thread.model || thread.model === activeModel?.currentValue,
        modelValue: model,
        modelName,
        rawFastOption: rawSideFast,
        acpConfig: thread.fastMode !== undefined
          ? { ...(tab.acpConfig ?? {}), [rawSideFast?.id ?? "service_tier"]: thread.fastMode ? "fast" : "default" }
          : tab.acpConfig,
        modelCapabilities: catalog?.modelCapabilities,
      })
    : null;
  const supportsFast = claude ? claudeFastSupported : Boolean(acpFast?.supported);
  const fastActive = supportsFast
    ? (claude ? (thread.fastMode ?? Boolean(tab.fastMode)) : Boolean(acpFast?.active))
    : false;
  const config: Record<string, string> = {};
  if (model) config[sideModel?.id ?? "model"] = model;
  if (effort) config[reported?.id ?? sideThought?.id ?? "thought_level"] = effort;
  if (!claude && acpFast?.supported) {
    config[acpFast.configId] = fastActive ? acpFast.onValue : acpFast.offValue;
  }
  const initial = { ...tab.acpConfig };
  clearAcpThought(initial, thought?.id ?? "thought_level");
  if (!claude && !acpFast?.supported) {
    delete initial.service_tier;
    if (rawSideFast) delete initial[rawSideFast.id];
  }
  const permission = sideChatPermissionOptions(state, tab, thread);
  delete initial.mode;
  delete initial[permission.configId];
  const primaryMode = findAcpConfigOption(primary, "mode");
  if (primaryMode) delete initial[primaryMode.id];
  if (permission.value && !permission.turbo) initial[permission.configId] = permission.value;
  const initialConfig = orderAcpInitialConfig({ ...initial, ...config });
  if (!permission.turbo && permission.configId === "mode" && permission.value === ACP_TURBO_MODE) {
    initialConfig.push({ configId: permission.configId, value: permission.value });
  }
  return {
    models,
    efforts,
    model,
    mainModel,
    effort,
    autoEffort,
    supportsFast,
    fastActive,
    config,
    initial: initialConfig,
  };
}

function makeSideChatThread(
  cwd?: string, index = 1, harness: HarnessId = "claude",
  permissions?: Pick<SideChatThread, "mode" | "acpConfig">,
): SideChatThread {
  return {
    id: newSideChatId(),
    title: defaultSideChatTitle(index),
    live: false,
    draft: "",
    queuedPrompts: [],
    injectedPrompts: [],
    ...permissions,
    chat: createChatState({ cwd, harness, cliMode: permissions?.mode === "bypass" ? "default" : permissions?.mode ?? "default" }),
  };
}

function makeSideChatPanel(cwd?: string, overrides: Partial<SideChatPanelState> = {}, harness: HarnessId = "claude", permissions?: Pick<SideChatThread, "mode" | "acpConfig">): SideChatPanelState {
  const first = makeSideChatThread(cwd, 1, harness, permissions);
  return {
    open: false,
    fullscreen: false,
    activeId: first.id,
    threads: [first],
    ...overrides,
  };
}

function ensurePanelHasThread(panel: SideChatPanelState, cwd?: string, harness: HarnessId = "claude", permissions?: Pick<SideChatThread, "mode" | "acpConfig">): SideChatPanelState {
  if (panel.threads.length > 0) {
    const validActive = panel.threads.some((t) => t.id === panel.activeId)
      ? panel.activeId
      : panel.threads[0].id;
    return validActive === panel.activeId ? panel : { ...panel, activeId: validActive };
  }
  const first = makeSideChatThread(cwd, 1, harness, permissions);
  return { ...panel, threads: [first], activeId: first.id };
}

function withTab(state: AppState, tabId: string, patch: (tab: TabState) => TabState, queueIndex?:number): Partial<AppState> {
  const tab = state.tabs[tabId];
  if (!tab) return {};
  let next = patch(tab);
  if (next.queuedPrompts !== tab.queuedPrompts && next.queuedPrompts.length !== tab.queuedPrompts.length) {
    const now = Date.now();
    const times = tab.task?.queuedAt ?? tab.queuedPrompts.map(()=>now);
    const diff = next.queuedPrompts.length - tab.queuedPrompts.length;
    const rawAt = queueIndex ?? (diff > 0 ? 0 : tab.queuedPrompts.findIndex((p,i)=>next.queuedPrompts[i] !== p));
    const at = rawAt < 0 ? 0 : Math.max(0, Math.min(rawAt, tab.queuedPrompts.length));
    const adjust = <T,>(values:T[], value:T) => {
      const result = values.slice();
      result.splice(at, Math.max(0,-diff), ...Array(Math.max(diff,0)).fill(value));
      return result;
    };
    const prevQIds = ensureAlignedQueueIds(tab.queuedPrompts, tab.task?.queuedIds);
    const nextQIds = prevQIds.slice();
    nextQIds.splice(at, Math.max(0, -diff), ...Array.from({ length: Math.max(diff, 0) }, () => nextQueuedPromptId()));
    const ids = tab.task?.routerQueue;
    const imgs = tab.task?.queuedImages;
    const atts = tab.task?.queuedAttachments;
    next = {...next,task:{...next.task,queuedAt:adjust(times,now),queuedIds:nextQIds,
      ...(ids && next.task?.routerQueue === ids ? {routerQueue:adjust(ids,null)} : {}),
      ...(imgs && next.task?.queuedImages === imgs ? {queuedImages:adjust(imgs,[])} : {}),
      ...(atts && next.task?.queuedAttachments === atts ? {queuedAttachments:adjust(atts,[])} : {})}};
  }
  next = normalizeTabQueuedIds(next);
  return { tabs: { ...state.tabs, [tabId]: next } };
}

function withActiveOrWelcomeTab(state: AppState, patch: (tab: TabState) => TabState): Partial<AppState> {
  if (state.activeTabId) {
    return withTab(state, state.activeTabId, patch);
  }
  return { welcomeTab: patch(state.welcomeTab) };
}

function newRightTabId(prefix: "sc" | "rev" | "files" | "term" | "launch" | "sub" | "task"): string {
  return `rt-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

const WORKBENCH_TAB_DEFAULTS = {
  review: { prefix: "rev", title: "Git" },
  files: { prefix: "files", title: "查看文件" },
  terminal: { prefix: "term", title: "终端" },
  subagents: { prefix: "sub", title: "子智能体" },
  tasks: { prefix: "task", title: "后台任务" },
} as const;

function openWorkbenchTab(
  sidePanel: SideChatPanelState,
  rightPanel: RightPanelState,
  kind: keyof typeof WORKBENCH_TAB_DEFAULTS,
  targetLauncher?: RightWorkbenchTab,
  reuse = true,
): { sidePanel: SideChatPanelState; rightPanel: RightPanelState } {
  const existing = reuse
    ? rightPanel.tabs.find((t) => t.kind === kind && t.id === rightPanel.activeId) ??
      rightPanel.tabs.find((t) => t.kind === kind)
    : undefined;
  if (existing) {
    const nextTabs = targetLauncher
      ? rightPanel.tabs.filter((t) => t.id !== targetLauncher.id)
      : rightPanel.tabs;
    return {
      sidePanel: { ...sidePanel, open: true },
      rightPanel: {
        ...rightPanel,
        open: true,
        fullscreenMainActive: false,
        activeId: existing.id,
        tabs: nextTabs,
      },
    };
  }
  const meta = WORKBENCH_TAB_DEFAULTS[kind];
  const nextTab: RightWorkbenchTab = {
    id: newRightTabId(meta.prefix),
    kind,
    title: meta.title,
  };
  const nextTabs = targetLauncher
    ? rightPanel.tabs.map((t) => (t.id === targetLauncher.id ? nextTab : t))
    : rightPanel.tabs.length === 1 && rightPanel.tabs[0].kind === "launcher"
      ? [nextTab]
      : [...rightPanel.tabs, nextTab];
  return {
    sidePanel: { ...sidePanel, open: true },
    rightPanel: {
      ...rightPanel,
      open: true,
      fullscreenMainActive: false,
      activeId: nextTab.id,
      tabs: nextTabs,
    },
  };
}

export const MAIN_CHAT_TAB = "main-chat";

function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from < 0 || to < 0 || from === to) return items;
  const next = items.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

// Keep only the active viewer mounted. Capture its position before switching
// files, and use the same ordered list when saving the workspace.
function snapshotFiles(rt: RightWorkbenchTab): PersistedOpenFileTab[] {
  const req = rt.fileRevealRequest;
  const files = rt.fileTabs ?? [];
  if (!req) return files.slice();
  const snapshot = fileViewerSnapshots.get(rt.id)?.();
  const live = snapshot?.path === req.path ? snapshot : undefined;
  const current: PersistedOpenFileTab = {
    path: req.path,
    line: live ? live.line : req.line,
    endLine: live ? live.endLine : req.endLine,
    scrollTop: live?.scrollTop ?? req.restoreScrollTop,
    ...(live?.selectionStartLine !== undefined ? { selectionStartLine: live.selectionStartLine } : {}),
    ...(live?.selectionEndLine !== undefined ? { selectionEndLine: live.selectionEndLine } : {}),
    ...(live?.selectionText !== undefined ? { selectionText: live.selectionText } : {}),
    ...(live?.selectionStartOffset !== undefined ? { selectionStartOffset: live.selectionStartOffset } : {}),
    ...(live?.selectionEndOffset !== undefined ? { selectionEndOffset: live.selectionEndOffset } : {}),
  };
  if (!files.length) return [current];
  return files.some((f) => f.path === req.path)
    ? files.map((f) => (f.path === req.path ? current : f))
    : [...files, current];
}

function restoreFile(file: PersistedOpenFileTab, fromTree = false): FileRevealRequest {
  return {
    path: file.path, line: file.line, endLine: file.endLine,
    fromHistory: true, fromTree, restoreScrollTop: file.scrollTop, seq: ++fileRevealSeq,
    ...(file.selectionStartLine !== undefined ? { restoreSelectionStartLine: file.selectionStartLine } : {}),
    ...(file.selectionEndLine !== undefined ? { restoreSelectionEndLine: file.selectionEndLine } : {}),
    ...(file.selectionText !== undefined ? { restoreSelectionText: file.selectionText } : {}),
    ...(file.selectionStartOffset !== undefined ? { restoreSelectionStartOffset: file.selectionStartOffset } : {}),
    ...(file.selectionEndOffset !== undefined ? { restoreSelectionEndOffset: file.selectionEndOffset } : {}),
  };
}

function revealInFiles(rt: RightWorkbenchTab, request: FileRevealRequest, preview = false): RightWorkbenchTab {
  const files = snapshotFiles(rt);
  const existing = files.find((f) => f.path === request.path);
  // Only replace a previous, clean attachment preview. Explicit tabs and
  // unsaved buffers remain open, including when previewing another attachment.
  if (!existing) {
    const previous = preview && rt.attachmentPreview && !getDirtyPathsForRightTab(rt.id).includes(rt.attachmentPreview)
      ? files.findIndex(f => f.path === rt.attachmentPreview) : -1;
    if (previous >= 0) files.splice(previous, 1, { path: request.path });
    else files.push({ path: request.path });
  }
  const resume = existing && request.line === undefined && !request.fromHistory;
  return {
    ...rt,
    fileTabs: files,
    attachmentPreview: preview && (!existing || rt.attachmentPreview === request.path) ? request.path : undefined,
    fileRevealRequest: resume ? restoreFile(existing, request.fromTree) : request,
  };
}

function rightTabForThread(thread: SideChatThread): RightWorkbenchTab {
  return {
    id: `rt-${thread.id}`,
    kind: "side_chat",
    title: thread.title,
    threadId: thread.id,
  };
}

function ensurePanels(
  state: AppState,
  mainTabId: string,
): { sidePanel: SideChatPanelState; rightPanel: RightPanelState; cwd?: string } {
  const cwd = state.tabs[mainTabId]?.cwd;
  let sidePanel = state.sideChats[mainTabId];
  let rightPanel = state.rightPanels[mainTabId];

  if (!sidePanel) {
    sidePanel = {
      open: rightPanel?.open ?? false,
      fullscreen: rightPanel?.fullscreen ?? false,
      activeId: "",
      threads: [],
    };
  } else if (sidePanel.threads.length > 0) {
    const validActive = sidePanel.threads.some((t) => t.id === sidePanel.activeId)
      ? sidePanel.activeId
      : sidePanel.threads[0].id;
    if (validActive !== sidePanel.activeId) {
      sidePanel = { ...sidePanel, activeId: validActive };
    }
  } else if (sidePanel.activeId !== "") {
    sidePanel = { ...sidePanel, activeId: "" };
  }

  if (!rightPanel) {
    const tabs = sidePanel.threads.map(rightTabForThread);
    const activeRt = tabs.find((rt) => rt.threadId === sidePanel.activeId)?.id ?? tabs[0]?.id ?? "";
    rightPanel = {
      open: sidePanel.open,
      fullscreen: sidePanel.fullscreen,
      fullscreenMainActive: false,
      activeId: activeRt,
      tabs,
    };
  } else {
    const normalizedActive =
      rightPanel.tabs.length > 0 && !rightPanel.tabs.some((t) => t.id === rightPanel.activeId)
        ? rightPanel.tabs[0].id
        : rightPanel.activeId;
    if (normalizedActive !== rightPanel.activeId || typeof rightPanel.fullscreenMainActive !== "boolean") {
      rightPanel = {
        ...rightPanel,
        activeId: normalizedActive,
        fullscreenMainActive: Boolean(rightPanel.fullscreenMainActive),
      };
    }
  }

  return { sidePanel, rightPanel, cwd };
}

function withPanels(
  state: AppState,
  mainTabId: string,
  updater: (
    sidePanel: SideChatPanelState,
    rightPanel: RightPanelState,
    cwd?: string,
  ) => { sidePanel: SideChatPanelState; rightPanel: RightPanelState },
): Partial<AppState> {
  const initial = ensurePanels(state, mainTabId);
  const next = updater(initial.sidePanel, initial.rightPanel, initial.cwd);
  return {
    sideChats: { ...state.sideChats, [mainTabId]: next.sidePanel },
    rightPanels: { ...state.rightPanels, [mainTabId]: next.rightPanel },
  };
}

function ensureRightPanelHasTab(
  sidePanel: SideChatPanelState,
  rightPanel: RightPanelState,
): { sidePanel: SideChatPanelState; rightPanel: RightPanelState } {
  if (rightPanel.tabs.length > 0) {
    const activeId = rightPanel.tabs.some((t) => t.id === rightPanel.activeId)
      ? rightPanel.activeId
      : rightPanel.tabs[0].id;
    return {
      sidePanel,
      rightPanel: activeId === rightPanel.activeId ? rightPanel : { ...rightPanel, activeId },
    };
  }
  const launcherTab: RightWorkbenchTab = {
    id: newRightTabId("launch"),
    kind: "launcher",
    title: "新建标签",
  };
  return {
    sidePanel,
    rightPanel: { ...rightPanel, activeId: launcherTab.id, tabs: [launcherTab] },
  };
}

function withSideChatPanel(
  state: AppState,
  mainTabId: string,
  patch: (panel: SideChatPanelState, cwd?: string) => SideChatPanelState,
): Partial<AppState> {
  const tab = state.tabs[mainTabId];
  if (!tab) return {};
  const cwd = tab.cwd;
  const existing = state.sideChats[mainTabId] ?? makeSideChatPanel(cwd, {}, tab.harness, inheritSideChatPermissions(state, tab));
  return { sideChats: { ...state.sideChats, [mainTabId]: patch(existing, cwd) } };
}

function withSideChatThread(
  state: AppState,
  mainTabId: string,
  threadId: string | undefined,
  patch: (thread: SideChatThread) => SideChatThread,
  queueIndex?: number,
): Partial<AppState> {
  return withSideChatPanel(state, mainTabId, (panel, cwd) => {
    const tab = state.tabs[mainTabId];
    const ready = ensurePanelHasThread(panel, cwd, tab.harness, inheritSideChatPermissions(state, tab));
    const targetId = threadId ?? ready.activeId;
    const idx = ready.threads.findIndex((t) => t.id === targetId);
    if (idx < 0) return ready;
    const prev = ready.threads[idx];
    let next = patch(prev);
    const prevQueue = prev.queuedPrompts ?? [];
    const nextQueue = next.queuedPrompts ?? [];
    if (next.queuedPrompts !== prev.queuedPrompts && nextQueue.length !== prevQueue.length) {
      const diff = nextQueue.length - prevQueue.length;
      const rawAt = queueIndex ?? (diff > 0 ? 0 : prevQueue.findIndex((p, i) => nextQueue[i] !== p));
      const at = rawAt < 0 ? 0 : Math.max(0, Math.min(rawAt, prevQueue.length));
      const adjust = <T,>(values: T[], value: T) => {
        const result = values.slice();
        result.splice(at, Math.max(0, -diff), ...Array(Math.max(diff, 0)).fill(value));
        return result;
      };
      const prevIds = ensureAlignedQueueIds(prevQueue, prev.queuedIds);
      const nextIds = prevIds.slice();
      nextIds.splice(at, Math.max(0, -diff), ...Array.from({ length: Math.max(diff, 0) }, () => nextQueuedPromptId()));
      const imgs = prev.queuedImages;
      const atts = prev.queuedAttachments;
      next = {
        ...next,
        ...(next.queuedIds === prev.queuedIds ? { queuedIds: nextIds } : {}),
        ...(imgs && next.queuedImages === imgs ? { queuedImages: adjust(imgs, []) } : {}),
        ...(atts && next.queuedAttachments === atts ? { queuedAttachments: adjust(atts, []) } : {}),
      };
    }
    next = normalizeSideThreadQueuedIds(next);
    const threads = ready.threads.slice();
    threads[idx] = next;
    return { ...ready, threads };
  });
}

function isSideChatThreadBusy(thread: SideChatThread): boolean {
  return (
    thread.chat.status === "running" ||
    thread.chat.status === "starting" ||
    (thread.injectedPrompts?.length ?? 0) > 0
  );
}

function hasSideChatThreadDraft(thread: SideChatThread): boolean {
  return (
    thread.draft.length > 0 ||
    (thread.quotes?.length ?? 0) > 0 ||
    (thread.attachments?.length ?? 0) > 0 ||
    Boolean(thread.sideChatHistory)
  );
}

function isReusableBtwThread(
  thread: SideChatThread | undefined,
  harness: HarnessId,
): thread is SideChatThread {
  return Boolean(
    thread &&
      thread.chat.harness === harness &&
      !isSideChatThreadBusy(thread) &&
      !(thread.queuedPrompts?.length) &&
      !hasSideChatThreadDraft(thread),
  );
}

function isEmptyIdleBtwThread(
  thread: SideChatThread | undefined,
  harness: HarnessId,
): thread is SideChatThread {
  return Boolean(isReusableBtwThread(thread, harness) && thread.chat.items.length === 0 && !thread.live);
}

function splitBtwSegmentsForDraft(segments: DraftSegment[]): {
  draft: string;
  quotes: SideChatQuote[];
} {
  const quotes: SideChatQuote[] = [];
  const textGroups: string[] = [];
  let currentText = "";
  for (const seg of segments) {
    if (seg.type === "quote") {
      if (currentText.trim()) textGroups.push(currentText.trim());
      currentText = "";
      quotes.push({
        id: seg.id || `side-quote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        text: seg.text,
      });
    } else if (seg.type === "text" || seg.type === "paste") {
      currentText += seg.text;
    }
  }
  if (currentText.trim()) textGroups.push(currentText.trim());
  return { draft: textGroups.join("\n\n"), quotes };
}

function resolveBtwTargetThreadInPanels(
  sidePanel: SideChatPanelState,
  rightPanel: RightPanelState,
  cwd: string | undefined,
  harness: HarnessId,
  draftHandoff?: { draft: string; quotes: SideChatQuote[] },
  permissions?: Pick<SideChatThread, "mode" | "acpConfig">,
): { sidePanel: SideChatPanelState; rightPanel: RightPanelState; threadId: string } {
  const existingSideTab =
    rightPanel.tabs.find((t) => t.id === rightPanel.activeId && t.kind === "side_chat") ??
    rightPanel.tabs.find((t) => t.kind === "side_chat");
  const activeCandidate =
    (existingSideTab?.threadId
      ? sidePanel.threads.find((t) => t.id === existingSideTab.threadId)
      : undefined) ?? sidePanel.threads.find((t) => t.id === sidePanel.activeId);

  let chosenThread: SideChatThread | undefined;
  let chosenRt: RightWorkbenchTab | undefined;

  if (isReusableBtwThread(activeCandidate, harness)) {
    chosenThread = activeCandidate;
    chosenRt =
      rightPanel.tabs.find((t) => t.kind === "side_chat" && t.threadId === activeCandidate.id) ??
      undefined;
  } else {
    for (const rt of rightPanel.tabs) {
      if (rt.kind !== "side_chat" || !rt.threadId) continue;
      const candidate = sidePanel.threads.find((t) => t.id === rt.threadId);
      if (isEmptyIdleBtwThread(candidate, harness)) {
        chosenThread = candidate;
        chosenRt = rt;
        break;
      }
    }
    if (!chosenThread) {
      chosenThread = sidePanel.threads.find((t) => isEmptyIdleBtwThread(t, harness));
      if (chosenThread) {
        chosenRt = rightPanel.tabs.find(
          (t) => t.kind === "side_chat" && t.threadId === chosenThread!.id,
        );
      }
    }
  }

  let nextThreads = sidePanel.threads;
  let nextTabs = rightPanel.tabs;

  if (!chosenThread) {
    const created = makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), harness, permissions);
    chosenThread = created;
    nextThreads = [...sidePanel.threads, created];
  }

  const targetId = chosenThread.id;
  if (draftHandoff) {
    nextThreads = nextThreads.map((t) =>
      t.id === targetId
        ? {
            ...t,
            draft: draftHandoff.draft,
            ...(draftHandoff.quotes.length > 0 ? { quotes: draftHandoff.quotes } : {}),
            focusSeq: (t.focusSeq ?? 0) + 1,
          }
        : t,
    );
  }

  if (!chosenRt) {
    const rt = rightTabForThread(chosenThread);
    const hasLoneLauncher =
      rightPanel.tabs.length === 1 && rightPanel.tabs[0].kind === "launcher";
    nextTabs = hasLoneLauncher ? [rt] : [...rightPanel.tabs, rt];
    chosenRt = rt;
  }

  return {
    threadId: targetId,
    sidePanel: {
      ...sidePanel,
      open: true,
      activeId: targetId,
      threads: nextThreads,
    },
    rightPanel: {
      ...rightPanel,
      open: true,
      fullscreenMainActive: false,
      activeId: chosenRt.id,
      tabs: nextTabs,
    },
  };
}

function dispatchLocal(tabId: string, action: LocalAction) {
  useApp.setState((state) =>
    withTab(state, tabId, (tab) => ({ ...tab, chat: reduceChat(tab.chat, action, Date.now()) })),
  );
}

function dispatchSideChatLocal(mainTabId: string, threadId: string, action: LocalAction) {
  useApp.setState((state) =>
    withSideChatThread(state, mainTabId, threadId, (thread) => ({
      ...thread,
      chat: reduceChat(thread.chat, action, Date.now()),
    })),
  );
}

function notice(tabId: string, text: string, level: "info" | "warn" | "error" = "error") {
  dispatchLocal(tabId, { kind: "local_notice", level, text });
}

function errorText(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function liveTabs(state: AppState): TabState[] {
  return Object.values(state.tabs).filter((tab) => tab.live || modeSwitchInFlight.has(tab.id));
}

function fallbackFileMeta(path: string): FileMeta {
  const name = path.split("/").filter(Boolean).pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const imageMedia: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
  };
  const videoMedia: Record<string, string> = {
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    m4v: "video/x-m4v",
  };
  const isRaster = ext in imageMedia;
  const fileKind: AttachmentKind =
    isRaster || ["svg", "bmp", "ico"].includes(ext)
      ? "image"
      : ext in videoMedia
        ? "video"
        : ["rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "c", "cpp", "h", "hpp", "css", "scss", "html", "json", "toml", "yaml", "yml", "sh", "zsh", "sql"].includes(ext)
          ? "code"
          : ["md", "mdx", "txt", "pdf", "doc", "docx", "csv", "log"].includes(ext)
            ? "doc"
            : "file";
  return {
    path,
    name,
    size: 0,
    isImage: isRaster,
    mediaType: imageMedia[ext] ?? videoMedia[ext] ?? null,
    fileKind,
  };
}

function firstUserTitle(tab: TabState): string | null {
  const first = tab.chat.items.find((item) => item.kind === "user");
  return first?.kind === "user" && first.text ? first.text.slice(0, 40) : null;
}

function settleClonedItems(items: Item[]): Item[] {
  return items.map((item) => {
    if (item.kind !== "assistant") return item;
    return {
      ...item,
      blocks: item.blocks.map((block) => {
        if (block.kind === "tool" && (block.status === "streaming" || block.status === "running")) {
          return { ...block, status: "interrupted" as const };
        }
        if (block.kind === "thinking" && !block.done) {
          return { ...block, done: true };
        }
        return block;
      }),
    };
  });
}

function toggleInList(list: string[], key: string): string[] {
  return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
}

const existingHelmInstall = hasExistingHelmPreferences();

export const useApp = create<AppState>((set, get) => {
  const managePlugins = pluginController(request => bridge.pluginManage(request), plugins => {
    const state = get();
    const statuses = { ...state.harnessStatuses };
    for (const previous of state.plugins) delete statuses[previous.id];
    registerPlugins(plugins);
    const refreshHistory: HarnessId[] = [];
    const activeUpdatePlugins = new Set<HarnessId>();
    const checkUpdatesFor: HarnessId[] = [];
    for (const plugin of plugins) {
      const installed = plugin.enabled && plugin.status === "ready";
      statuses[plugin.id] = { id: plugin.id, label: plugin.name, version: plugin.version,
        installed, binPath: plugin.runtime?.command ?? null };
      if (installed && !state.harnessStatuses[plugin.id]?.installed && hasCapability(plugin.id, "session.list"))
        refreshHistory.push(plugin.id);
      if (installed && hasCapability(plugin.id, "updates")) {
        activeUpdatePlugins.add(plugin.id);
        if (state.booted && !state.harnessUpdates[plugin.id]) {
          checkUpdatesFor.push(plugin.id);
        }
      }
    }
    let nextUpdates = state.harnessUpdates;
    let nextResults = state.harnessUpdateResults;
    let nextChangelogs = state.harnessChangelogs;
    for (const key of Object.keys(state.harnessUpdates) as HarnessId[]) {
      if (!isPluginId(key) || activeUpdatePlugins.has(key) || state.harnessUpdating[key]) continue;
      if (nextUpdates === state.harnessUpdates) nextUpdates = { ...state.harnessUpdates };
      delete nextUpdates[key];
      if (key in nextResults) {
        if (nextResults === state.harnessUpdateResults) nextResults = { ...state.harnessUpdateResults };
        delete nextResults[key];
      }
      if (key in nextChangelogs) {
        if (nextChangelogs === state.harnessChangelogs) nextChangelogs = { ...state.harnessChangelogs };
        delete nextChangelogs[key];
      }
    }
    set({
      plugins,
      pluginsLoaded: true,
      harnessStatuses: statuses,
      ...(nextUpdates !== state.harnessUpdates ? { harnessUpdates: nextUpdates } : {}),
      ...(nextResults !== state.harnessUpdateResults ? { harnessUpdateResults: nextResults } : {}),
      ...(nextChangelogs !== state.harnessChangelogs ? { harnessChangelogs: nextChangelogs } : {}),
    });
    refreshHistory.forEach(refreshAcpHistoryOnce);
    if (checkUpdatesFor.length > 0) {
      void get().checkHarnessUpdates(checkUpdatesFor);
    }
    if (state.booted) chooseWelcomeHarness();
  }, message => get().showToast(message, "warn"));
  const refreshPlugins = () => void managePlugins().catch(error => {
    set({ pluginsLoaded: true });
    get().showToast(msg("运行环境插件检测失败：") + errorText(error), "warn");
  });
  const maybeCheckClaudeUpdateOnGuardReady = (wasReady: boolean, status: GuardStatus) => {
    if (get().guardEnabled !== true || wasReady || !status.canLaunch) return;
    const existing = get().harnessUpdates.claude;
    if ((!existing || existing.error != null) && !get().harnessUpdateChecking) {
      void get().checkHarnessUpdates(["claude"]);
    }
  };
  const updateWorkspace = (updater: (prev: WorkspaceMeta) => WorkspaceMeta) => {
    set((state) => {
      const next = updater(state.workspace);
      saveWorkspaceMeta(next);
      return {
        workspace: next,
        ...(next.archivedIds !== state.workspace.archivedIds && { tabs: clearArchivedReminders(state, next.archivedIds) }),
      };
    });
  };

  /**
   * Snapshot currently known top-level projects into `manualProjectOrder` before
   * creating/updating a session so existing projects stay anchored in manual mode.
   */
  const freezeManualProjectOrder = (extraCwds?: string[]) => {
    const current = get();
    if (current.workspace.sidebarSort !== "manual") return;
    const currentOrder = computeCurrentProjectOrder({
      sessions: current.sessions,
      tabs: Object.values(current.tabs),
      workspace: current.workspace,
      recentProjects: current.recentProjects,
    });
    const resolvedExtras = (extraCwds ?? [])
      .filter(Boolean)
      .map((cwd) => resolveTopLevelProjectCwd(cwd, current.workspace.worktreeSpaces));
    const merged = mergeMissingOrder(current.workspace.manualProjectOrder, [
      ...currentOrder,
      ...resolvedExtras,
    ]);
    if (merged !== current.workspace.manualProjectOrder) {
      updateWorkspace((w) => ({
        ...w,
        manualProjectOrder: mergeMissingOrder(w.manualProjectOrder, [
          ...currentOrder,
          ...resolvedExtras,
        ]),
      }));
    }
  };

  const confirmAndDiscardTabFileDrafts = (tabIds: readonly string[]): boolean => {
    const dirtyByRightTab: { rightTabId: string; paths: string[] }[] = [];
    const diffDrafts = tabIds.flatMap(tabDiffDrafts);
    const allDirtyPaths = diffDrafts.map(([, draft]) => draft.path);
    const panels = get().rightPanels;
    for (const tid of tabIds) {
      const panel = panels[tid];
      if (!panel) continue;
      for (const rt of panel.tabs) {
        if (rt.kind !== "files") continue;
        const paths = getDirtyPathsForRightTab(rt.id);
        if (paths.length > 0) {
          dirtyByRightTab.push({ rightTabId: rt.id, paths });
          allDirtyPaths.push(...paths);
        }
      }
    }
    if (allDirtyPaths.length === 0) return true;
    if (!confirmDiscardFileDrafts(allDirtyPaths)) return false;
    for (const [key, draft] of diffDrafts) discardDiffDraft(key, draft);
    for (const entry of dirtyByRightTab) {
      discardDraftsForRightTab(entry.rightTabId, entry.paths);
      clearRightTabDraftTracking(entry.rightTabId);
    }
    return true;
  };

  const deleteArchivedOne = async (key: string, silentSuccess: boolean): Promise<boolean> => {
    const initial = get();

    const matchingTab = Object.values(initial.tabs).find((t) => t.chat.sessionId === key || t.id === key);
    const matchingSession = initial.sessions.find(
      (s) => s.id === key || (matchingTab?.chat.sessionId !== undefined && s.id === matchingTab.chat.sessionId),
    );
    if (!initial.workspace.archivedIds.includes(key) && !isAcp(matchingTab?.harness ?? matchingSession?.harness ?? "claude")) return false;
    if (matchingTab && !confirmAndDiscardTabFileDrafts([matchingTab.id])) return false;
    const harness = matchingTab?.harness ?? matchingSession?.harness ?? "claude";

    const hasLiveSideChat = matchingTab
      ? Boolean(initial.sideChats[matchingTab.id]?.threads.some((t) => t.live))
      : false;
    if (matchingTab && (isAcp(harness) || matchingTab.live || hasLiveSideChat)) {
      if (!await get().stopProcess(matchingTab.id) && isAcp(harness)) {
        get().showToast(msg("会话仍在退出，请稍后再删"), "error");
        return false;
      }
    }
    const latestTab = matchingTab ? get().tabs[matchingTab.id] : undefined;
    const sessionId = matchingSession?.id ?? latestTab?.chat.sessionId ?? matchingTab?.chat.sessionId ?? null;
    if (sessionId) {
      try {
        if (harness === "codex") {
          if (await bridge.acpDeleteSessions(harness, [sessionId]) !== 1) throw new Error(msg("未删除会话"));
          unlinkCodex(sessionId);
        } else if (harness === "kimi") {
          unlinkKimi(sessionId);
        } else if (isExternalAcp(harness)) {
          hideAcpSession(harness, sessionId);
        } else if (isAcp(harness)) {
          if (await bridge.acpDeleteSessions(harness, [sessionId]) !== 1) throw new Error(msg("未删除会话"));
          scheduleAcpList(true);
        } else await bridge.deleteSession(sessionId);
      } catch (error) {
        get().showToast(msg("删除会话失败：{error}", { error: errorText(error) }), "error");
        return false;
      }
    }
    if (matchingTab && isAcp(harness)) {
      for (const thread of get().sideChats[matchingTab.id]?.threads ?? []) {
        if (thread.acpSessionId) await closeSideProcess(matchingTab.id, thread, harness);
      }
    }

    const completedKey = harness + ":" + (sessionId ?? key);
    forgetSession(harness, matchingTab?.id, sessionId);
    persistCompletion(completedKey);
    const keysToRemove = new Set<string>([key]);
    if (matchingTab) keysToRemove.add(matchingTab.id);
    if (sessionId) keysToRemove.add(sessionId);

    // Commit drafts and generations outlive the Review pane, so they end with the tab itself.
    if (matchingTab) disposeCommitGen(matchingTab.id);

    set((state) => {
      const completedTasks = { ...state.completedTasks };
      delete completedTasks[completedKey];
      const nextTabs = { ...state.tabs };
      const nextSideChats = { ...state.sideChats };
      const nextRightPanels = { ...state.rightPanels };
      if (matchingTab) {
        delete nextTabs[matchingTab.id];
        delete nextSideChats[matchingTab.id];
        delete nextRightPanels[matchingTab.id];
      }

      const nextAliases = { ...state.workspace.sessionAliases };
      const routerTitleAt = { ...state.workspace.routerTitleAt };
      const unarchivedAt = { ...state.workspace.unarchivedAt };
      for (const removeKey of keysToRemove) {
        delete routerTitleAt[removeKey];
        delete nextAliases[removeKey];
        delete unarchivedAt[removeKey];
      }
      const nextWorkspace: WorkspaceMeta = {
        ...state.workspace,
        archivedIds: state.workspace.archivedIds.filter((k) => !keysToRemove.has(k)),
        pinnedIds: state.workspace.pinnedIds.filter((k) => !keysToRemove.has(k)),
        manualOrder: state.workspace.manualOrder.filter((k) => !keysToRemove.has(k)),
        sessionAliases: nextAliases,
        routerTitleAt,
        unarchivedAt,
      };
      saveWorkspaceMeta(nextWorkspace);

      let nextActiveTabId = state.activeTabId;
      if (matchingTab && state.activeTabId === matchingTab.id) {
        const archivedSet = new Set(nextWorkspace.archivedIds);
        const candidates = Object.values(nextTabs)
          .filter((t) => !archivedSet.has(t.id) && !(t.chat.sessionId && archivedSet.has(t.chat.sessionId)))
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        nextActiveTabId = candidates[0]?.id ?? null;
      }

      const nextSessions = sessionId
        ? state.sessions.filter((s) => s.id !== sessionId)
        : state.sessions;

      return {
        completedTasks,
        tabs: nextTabs,
        sideChats: nextSideChats,
        rightPanels: nextRightPanels,
        activeTabId: nextActiveTabId,
        sessions: nextSessions,
        workspace: nextWorkspace,
      };
    });

    if (!silentSuccess) {
      get().showToast(removesLocally(harness) ? msg("已从 Helm 移除，原会话已保留") : msg("已永久删除会话"), "info");
    }
    return true;
  };

  const promoteWelcomeTab = (cwdOverride?: string): string | null => {
    const state = get();
    const welcome = state.welcomeTab;
    const cwd = (cwdOverride ?? welcome.cwd).trim();
    if (!cwd) return null;
    freezeManualProjectOrder([cwd]);

    const id = newTabId();
    const now = Date.now();
    const cliMode = welcome.mode === "bypass" ? "default" : welcome.mode;
    const promotedTab: TabState = {
      ...welcome,
      id,
      cwd,
      projectName: projectNameOf(cwd),
      lastActiveAt: now,
      updatedAt: now,
      chat: {
        ...welcome.chat,
        cwd,
        cliMode,
      },
    };
    const nextDefaults = defaultNewChatModelAndEffort(state);
    const resetWelcome = makeTab(
      { id: WELCOME_TAB_ID, cwd },
      state.settings,
      nextDefaults,
    );

    set((prev) => {
      skipWelcomeDraftClear = true;
      try {
        return {
          tabs: { ...prev.tabs, [id]: promotedTab },
          activeTabId: id,
          welcomeTab: resetWelcome,
          recentProjects: rememberProject(prev.recentProjects, cwd),
        };
      } finally {
        skipWelcomeDraftClear = false;
      }
    });
    if (!isAcp(promotedTab.harness) && get().authLoggedIn === null && canLaunchClaude(get())) {
      void get().checkAuth(cwd);
    }
    return id;
  };

  const blurActiveElementOnPageSwitch = (): void => {
    if (typeof document === "undefined") return;
    const active = document.activeElement as { blur?: () => void } | null;
    if (active && active !== document.body && typeof active.blur === "function") {
      active.blur();
    }
  };

  const initialSettings = previewAgy ? { ...loadSettings(), defaultHarness: "recent" as const } : loadSettings();
  const initialWorkspace = loadWorkspaceMeta();
  let pendingAcpRestore: PersistedSessionRef | null = null;
  const restoredTabs: Record<string, TabState> = {};
  const restoredSides: Record<string, SideChatPanelState> = {};
  const restoredPanels: Record<string, RightPanelState> = {};
  for (const {sessionId,task,sideQueues,queueHold,...saved} of readTasks()) {
    restoredTabs[saved.id] = makeTab({
      ...saved, task:{ ...task, paused:true, restored:!!sessionId },
      queueHold: saved.queuedPrompts.length ? queueHold ?? "restored" : undefined,
      ...(sessionId && saved.harness === "antigravity"
        ? { acpConfig: resumedAcpConfig(loadAcpDefaults(), saved.harness) } : {}),
      lastError: !!task.error,
      chat:createChatState({cwd:saved.cwd, sessionId, harness:saved.harness}),
    },initialSettings);
    if (!sideQueues?.length) continue;
    const drafts = sessionId ? listSideChatDraftsForSession(draftSessionKey(saved.harness, sessionId)) : [];
    const threads = sideQueues.map((row, i) => normalizeSideThreadQueuedIds({
      ...makeSideChatThread(saved.cwd, i + 1, saved.harness),
      ...row,
      queueHold: row.queueHold ?? "restored",
    }));
    for (const { threadId, draft } of drafts) {
      let thread = threads.find(t => t.id === threadId);
      if (!thread) {
        thread = { ...makeSideChatThread(saved.cwd, threads.length + 1, saved.harness), id: threadId };
        threads.push(thread);
      }
      thread.draft = draft.draft;
      thread.quotes = draft.quotes;
    }
    const tabs = threads.map(rightTabForThread);
    restoredSides[saved.id] = { open: true, fullscreen: false, activeId: threads[0].id, threads };
    restoredPanels[saved.id] = {
      open: true, fullscreen: false, fullscreenMainActive: false, activeId: tabs[0].id, tabs,
    };
  }

  function clearTaskReminders(state: AppState, matches: (tab: TabState) => boolean) {
    let tabs = state.tabs;
    for (const tab of Object.values(state.tabs)) {
      if ((!tab.unread && !tab.lastError && !tab.task?.error) || !matches(tab)) continue;
      if (tabs === state.tabs) tabs = { ...tabs };
      const cleared: TabState = {
        ...tab,
        unread: false,
        lastError: false,
        task: tab.task ? { ...tab.task, error: undefined, failedAt: undefined } : tab.task,
      };
      // Drop only untouched placeholders restored solely for a reminder. Keep the
      // original snapshot for completion history, and never close an opened tab.
      if (tab === restoredTabs[tab.id] && tab.id !== state.activeTabId && !restoredSides[tab.id] && !groupOf(cleared)) {
        delete tabs[tab.id];
      } else {
        tabs[tab.id] = cleared;
      }
    }
    return tabs;
  }

  function clearArchivedReminders(state: AppState, archivedIds: string[]) {
    return clearTaskReminders(state, (tab) => isArchived(archivedIds, tab.id, tab.chat.sessionId));
  }

  for (const id of initialWorkspace.acpSideSessionIds) knownSideSessionIds.add(id);
  const initialRecentProjects = loadRecentProjects();
  const initialInitModelCache = loadInitModelCache();
  const initialRecentModelPrefs = loadRecentModelPrefs();
  const initialWelcomeCwd = resolveDefaultWelcomeCwd(
    initialRecentProjects,
    initialWorkspace,
    [],
  );
  const initialWelcomeDefaults = defaultNewChatModelAndEffort({
    lastInit: null,
    initModelCache: initialInitModelCache,
    provider: null,
    settings: initialSettings,
    recentModelPrefs: initialRecentModelPrefs,
  });

  return {
    guard: null,
    guardEnabled: null,
    detectingHarnesses: false,
    needsHarnessChoice: !previewAgy && savedRecentHarness() === null && initialSettings.defaultHarness === "recent",
    switchingGuard: false,
    localClaudeBin: undefined,
    guardReceivedAt: 0,
    cliVersion: null,
    authLoggedIn: null,
    authMethod: null,
    sessions: [],
    sessionsLoaded: {},
    harnessCatalog: loadHarnessCatalog(),
    acpDefaults: loadAcpDefaults(),
    acpModelThoughts: loadAcpModelThoughts(),
    harnessStatuses: {},
    plugins: [],
    pluginsLoaded: false,
    managePlugins,
    harnessUsage: loadHarnessUsage(),
    harnessUpdates: {},
    harnessUpdateChecking: false,
    harnessUpdating: {},
    harnessUpdateProgress: {},
    harnessUpdateResults: {},
    harnessChangelogs: {},
    dismissedUpdates: loadDismissedUpdates(),
    tabs: restoredTabs,
    welcomeTab: makeTab(
      { id: WELCOME_TAB_ID, cwd: initialWelcomeCwd },
      initialSettings,
      initialWelcomeDefaults,
    ),
    sideChats: restoredSides,
    rightPanels: restoredPanels,
    fileNavHistories: {},
    activeTabId: null,
    lastInit: null,
    initModelCache: initialInitModelCache,
    recentModelPrefs: initialRecentModelPrefs,
    extensions: null,
    settings: initialSettings,
    workspace: initialWorkspace,
    sidebarProject: null,
    setSidebarProject: (sidebarProject) => set({ sidebarProject }),
    recentProjects: initialRecentProjects,
    settingsOpen: false,
    settingsSection: "general",
    provider: null,
    providerOpen: false,
    providerView: null,
    worktreeDialog: null,
    worktreeRemoveTarget: null,
    forkingTabs: {},
    recallingTabs: {},
    switchingModeTabs: {},
    chatScrollRequest: null,
    toast: null,
    booted: false,
    completedTasks: {},
    tasksOpen:false,
    globalPage:'tasks',
    automationTarget: undefined,
    cloudTarget: undefined,
    showTasks: (taskTarget) => {
      blurActiveElementOnPageSwitch();
      set({tasksOpen:true,globalPage:'tasks',taskTarget,automationTarget:undefined,cloudTarget:undefined});
    },
    showUsage: () => {
      blurActiveElementOnPageSwitch();
      set({tasksOpen:true,globalPage:'usage',taskTarget:undefined,automationTarget:undefined,cloudTarget:undefined});
    },
    showSchedules: () => {
      blurActiveElementOnPageSwitch();
      set({tasksOpen:true,globalPage:'schedules',taskTarget:undefined,automationTarget:undefined,cloudTarget:undefined});
    },
    showAutomations: (automationTarget) => {
      blurActiveElementOnPageSwitch();
      set({tasksOpen:true,globalPage:'automations',taskTarget:undefined,automationTarget,cloudTarget:undefined});
    },
    showCloud: (cloudTarget) => {
      blurActiveElementOnPageSwitch();
      set({tasksOpen:true,globalPage:'cloud',taskTarget:undefined,automationTarget:undefined,cloudTarget});
    },
    leaveTasks: () => {
      blurActiveElementOnPageSwitch();
      set(state => ({
        tasksOpen:false, taskTarget:undefined, automationTarget:undefined, cloudTarget:undefined,
        ...(state.activeTabId ? withTab(state,state.activeTabId,t=>({...t,unread:false})) : {}),
      }));
    },
    setTaskDraft: (id,draft) => set(s=>withTab(s,id,t=>({...t,task:{...t.task,draft}}))),
    setTaskDraftImages: (id, draftImages) =>
      set((s) =>
        withTab(s, id, (t) => ({
          ...t,
          task: { ...t.task, draftImages: draftImages.length > 0 ? draftImages : undefined },
        })),
      ),
    addTaskDraftImages: (id, images) => {
      if (images.length === 0) return;
      const current = get().tabs[id];
      if (!current) return;
      if (rejectsImages(current)) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      set((s) =>
        withTab(s, id, (t) => {
          const prev = t.task?.draftImages ?? [];
          const seen = new Set(prev.map((img) => img.id));
          const appended = images.filter((img) => img.data && !seen.has(img.id) && seen.add(img.id));
          if (appended.length === 0) return t;
          return { ...t, task: { ...t.task, draftImages: [...prev, ...appended] } };
        }),
      );
    },
    removeTaskDraftImage: (id, imageId) =>
      set((s) =>
        withTab(s, id, (t) => {
          const next = (t.task?.draftImages ?? []).filter((img) => img.id !== imageId);
          return { ...t, task: { ...t.task, draftImages: next.length > 0 ? next : undefined } };
        }),
      ),
    addTaskImagePaths: async (id, paths) => {
      if (paths.length === 0) return;
      const current = get().tabs[id];
      if (!current) return;
      if (rejectsImages(current)) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      const images: UserImage[] = [];
      let skipped = 0;
      for (const path of paths) {
        try {
          const img = await bridge.readImageFile(path);
          if (img.data) {
            images.push({ id: makeAttachmentId("img"), mediaType: img.mediaType, data: img.data });
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        }
      }
      if (images.length > 0) get().addTaskDraftImages(id, images);
      if (skipped > 0) {
        get().showToast(images.length > 0 ? msg("已跳过非图片或无法读取的文件") : msg("追加消息仅支持添加图片文件"), "warn");
      }
    },
    ignoreTaskError: (id) =>
      set((state) => {
        const tab = state.tabs[id];
        if (!tab) return {};
        const cleared: TabState = {
          ...tab,
          lastError: false,
          task: tab.task ? { ...tab.task, error: undefined, failedAt: undefined } : tab.task,
        };
        const backedBySession = Boolean(
          tab.chat.sessionId &&
            state.sessions.some(
              (session) => session.id === tab.chat.sessionId && session.harness === tab.harness,
            ),
        );
        if (
          tab === restoredTabs[id] &&
          id !== state.activeTabId &&
          backedBySession &&
          !restoredSides[id] && !groupOf(cleared)
        ) {
          const tabs = { ...state.tabs };
          delete tabs[id];
          return { tabs };
        }
        return { tabs: { ...state.tabs, [id]: cleared } };
      }),
    markTaskRead: (id) => set((state) => withTab(state, id, (tab) => ({ ...tab, unread: false }))),
    continueQueue: async id => {
      flushEvents();
      const tab = get().tabs[id];
      if (!tab?.queuedPrompts.length || ["pending","running"].includes(groupOf(tab) || "")) return;
      if (isEditingQueuedItem(id, tab.task?.queuedIds)) return;
      // Older saved queues have no ids. Pin the head before history replay,
      // which may otherwise assign ids or remove a row with identical text.
      const normalized = normalizeTabQueuedIds(tab);
      if (normalized !== tab) set(state => ({ tabs: { ...state.tabs, [id]: normalized } }));
      if (tab.task?.routerQueue?.[0] && !canReserve(get(),id))
        return get().showToast(msg("运行名额已满，消息仍在队列中"),"info");
      if (missingQueueImage(normalized.task?.queuedAttachments?.[0])) {
        return get().showToast(msg("无法读取队列图片，请重新添加后再发送"), "warn");
      }
      if (!canLaunchTab(get(),tab)) return get().showToast(msg("{value}，消息已保留", { value: tabUnavailableReason(get(),tab) }),"warn");
      if (!await restoreHistory(id)) return;
      flushEvents();
      const ready=get().tabs[id];
      if (!ready || isEditingQueuedItem(id, ready.task?.queuedIds) ||
        ready.task?.queuedIds?.[0] !== normalized.task?.queuedIds?.[0] ||
        ready.queuedPrompts.length===0 || ready.queuedPrompts[0]!==tab.queuedPrompts[0] || ready.task?.routerQueue?.[0]!==tab.task?.routerQueue?.[0] ||
        ready.chat.pending.length || ready.chat.status==="running" || ready.chat.status==="starting") return;
      if (ready.task?.routerQueue?.[0] && !canReserve(get(),id)) {
        waitingWorkers.set(id,ready.task.routerQueue[0]);
        return;
      }
      if (missingQueueImage(ready.task?.queuedAttachments?.[0])) {
        return get().showToast(msg("无法读取队列图片，请重新添加后再发送"), "warn");
      }
      const [prompt, ...rest] = ready.queuedPrompts;
      const images = ready.task?.queuedImages?.[0];
      const attachments = ready.task?.queuedAttachments?.[0];
      set(state => withTab(state,id,t=>({...t,queueHold:undefined,queuedPrompts:rest}),0));
      await sendQueuedPrompt(id,prompt,true,ready.task?.routerQueue?.[0],images,attachments);
    },

    boot: async () => {
      const savedWorkspace = loadWorkspaceState();
      suppressWorkspaceSave = true;
      try {
        const pendingImages = queueImages(get());
        if (pendingImages.size) {
          try {
            const images = await loadQueueImages(pendingImages);
            set(state => hydrateQueueImages(state, images));
          } catch {
            get().showToast(msg("无法读取队列图片，请重新添加后再发送"), "warn");
          }
        }
        // Older task snapshots can still contain unread/error reminders for archived sessions.
        set((state) => ({ tabs: clearArchivedReminders(state, state.workspace.archivedIds) }));
        try {
          const saved = await loadCompleted();
          const completedTasks = Object.fromEntries(saved.map(row => [row.key, row]));
          // Migrate the previous version's pending, unread results once.
          for (const tab of Object.values(restoredTabs)) {
            const result = tab.task?.completed?.at(-1);
            if (!result) continue;
            const row = completedTask(tab, result);
            if (!completedTasks[row.key] || completedTasks[row.key].result.at < result.at) {
              completedTasks[row.key] = row;
              persistCompletion(row);
            }
          }
          set({ completedTasks });
        } catch {
          get().showToast(msg("无法读取已完成任务记录"), "error");
        }
        await bridge.onSessionEvent((payload) => {
          if (isEphemeralProcessId(payload.tabId) || payload.tabId.startsWith("router:")) return;
          if (payload.event.kind === "init") {
            settleSideInitWaiter(payload.tabId, "ready");
          } else if (
            payload.event.kind === "cli" &&
            payload.event.value.type === "system" &&
            payload.event.value.subtype === "init"
          ) {
            settleSideInitWaiter(payload.tabId, "ready");
          } else if (payload.event.kind === "exit") {
            settleSideInitWaiter(payload.tabId, "exited");
          }
          eventQueue.push(payload);
          scheduleFlush();
        });
        await bridge.onHarnessUpdateProgress?.((progress) => {
          if (!progress?.id || !progress.detail) return;
          set((state) => {
            if (!state.harnessUpdating[progress.id]) return state;
            if (state.harnessUpdateProgress[progress.id] === progress.detail) return state;
            return {
              harnessUpdateProgress: {
                ...state.harnessUpdateProgress,
                [progress.id]: progress.detail,
              },
            };
          });
        });
        await bridge.onGuardStatus((status) => {
          if (get().guardEnabled !== true || get().switchingGuard) return;
          const shouldFetchVersion = status.reachable && get().cliVersion === null;
          const wasReady = get().guard?.canLaunch === true;
          set({
            guard: status,
            guardReceivedAt: Date.now(),
            ...(status.reachable ? {} : { cliVersion: null }),
          });
          if (shouldFetchVersion) void get().refreshCliVersion();
          if (!wasReady && status.canLaunch) void get().checkAuth(get().welcomeTab.cwd);
          maybeCheckClaudeUpdateOnGuardReady(wasReady, status);
        });
        await bridge.onHarnessAuthChanged?.(({ harness, generation }) => {
          if (isHarnessId(harness)) {
            void get().handleHarnessAuthChanged(harness, generation);
          }
        });
        await bridge.onHarnessCatalogChanged?.(({ harness, cwd }) => {
          if (isHarnessId(harness)) void refreshAffectedHarnessCatalog(harness, cwd);
        });
        await bridge.onCommitCleanupWarning?.(({ message }) => {
          if (message.trim()) get().showToast(message, "warn");
        });
        refreshPlugins();
        const harnessInitPromise = get().refreshHarnessStatus("startup", savedWorkspace.activeSession?.cwd ?? savedWorkspace.welcomeCwd);
        for (const id of get().workspace.acpSideSessionIds) void deleteSideSession("antigravity", id);
        try {
          const guardEnabled = await bridge.initClaudeMode(existingHelmInstall);
          set({ guardEnabled });
          if (guardEnabled) await get().refreshGuard();
          else await get().refreshLocalClaude();
        } catch (error) {
          get().showToast(msg("无法初始化 Claude 运行环境：{error}", { error: errorText(error) }), "error");
        }
        await Promise.all([get().refreshSessions(), get().refreshProvider()]);
        void get().refreshExtensions();

        // Restore last active session (without starting live CLI processes) or welcome cwd,
        // only when the user has not already navigated during boot.
        const tryRestoreSession = async (ref: PersistedSessionRef): Promise<boolean> => {
          if (get().activeTabId !== null || get().tasksOpen) return true;
          const existingTab = Object.values(get().tabs).find(
            (tab) =>
              tab.chat.sessionId === ref.sessionId &&
              tab.harness === ref.harness &&
              (!ref.cwd || !tab.cwd || tab.cwd === ref.cwd),
          );
          if (existingTab) {
            const sKey = draftSessionKey(existingTab.harness, ref.sessionId);
            hydrateTabDraftIfEmpty(existingTab.id, sKey);
            restoreSessionWorkbenchAndSideDrafts(existingTab.id, sKey, existingTab.harness, existingTab.cwd);
            set({ activeTabId: existingTab.id });
            if (!isAcp(existingTab.harness) && existingTab.task?.restored) {
              void restoreHistory(existingTab.id);
            }
            return true;
          }
          const matchedSession = get().sessions.find(
            (s) =>
              (s.harness ?? "claude") === ref.harness &&
              s.id === ref.sessionId &&
              (!ref.cwd || s.cwd === ref.cwd) &&
              !routerPath(s.cwd),
          );
          if (!matchedSession) return false;
          const harness = matchedSession.harness ?? "claude";
          if (isAcp(harness)) {
            const id = newTabId();
            const tab = makeTab(
              {
                id,
                cwd: matchedSession.cwd,
                title: matchedSession.title,
                harness,
                updatedAt: matchedSession.modifiedAtMs,
                task: { restored: true, paused: true },
                acpConfig: resumedAcpConfig(get().acpDefaults, harness),
                chat: createChatState({
                  cwd: matchedSession.cwd,
                  sessionId: matchedSession.id,
                  harness,
                }),
              },
              get().settings,
            );
            const sKey = draftSessionKey(harness, matchedSession.id);
            set((s) => ({
              tabs: { ...s.tabs, [id]: tab },
              activeTabId: id,
              recentProjects: matchedSession.cwd && !s.workspace.archivedIds.includes(matchedSession.id)
                ? rememberProject(s.recentProjects, matchedSession.cwd)
                : s.recentProjects,
            }));
            hydrateTabDraftIfEmpty(id, sKey);
            restoreSessionWorkbenchAndSideDrafts(id, sKey, harness, matchedSession.cwd);
            if (matchedSession.cwd) void get().refreshExtensions(matchedSession.cwd);
            return true;
          }
          await get().openSession(matchedSession);
          return true;
        };

        pendingAcpRestore = null;
        if (get().activeTabId === null && !get().tasksOpen) {
          const activeRef = savedWorkspace.activeSession;
          if (activeRef) {
            const restoredNow = await tryRestoreSession(activeRef);
            if (!restoredNow && isAcp(activeRef.harness)) {
              pendingAcpRestore = activeRef;
            }
          } else if (
            savedWorkspace.welcomeCwd &&
            !tabHasDraftContent(get().welcomeTab)
          ) {
            const cleanWelcome = savedWorkspace.welcomeCwd;
            set((state) => ({
              welcomeTab: {
                ...state.welcomeTab,
                cwd: cleanWelcome,
                projectName: projectNameOf(cleanWelcome),
                chat: { ...state.welcomeTab.chat, cwd: cleanWelcome },
              },
            }));
            hydrateTabDraftIfEmpty(WELCOME_TAB_ID, draftWelcomeKey(cleanWelcome));
          } else if (get().welcomeTab.cwd) {
            hydrateTabDraftIfEmpty(WELCOME_TAB_ID, draftWelcomeKey(get().welcomeTab.cwd));
          }
        }

        set({ booted: true });
        void harnessInitPromise.then(async () => {
          chooseWelcomeHarness();
          await Promise.allSettled([codexSyncInFlight, ...pendingBuiltinLists()]);
          const pending = pendingAcpRestore;
          pendingAcpRestore = null;
          if (pending && get().activeTabId === null && !get().tasksOpen) {
            const prevSuppress = suppressWorkspaceSave;
            suppressWorkspaceSave = true;
            try {
              await tryRestoreSession(pending);
            } finally {
              suppressWorkspaceSave = prevSuppress;
            }
          }
          if (get().booted) freezeManualProjectOrder();
        });
      } finally {
        suppressWorkspaceSave = false;
      }
    },

    refreshHarnessUsage: async (harness, reason = "open") => {
      if (!hasCapability(harness, "quota")) return;
      // A third-party endpoint has no subscription quota to ask for.
      if (harness === "claude" && activeProviderProfile(get().provider)) return;
      if (reason !== "force" && usageInFlight.has(harness)) return;
      if (reason === "force" && usageForceInFlight.has(harness)) return;
      const previous = get().harnessUsage[harness];
      const now = Date.now();
      if (reason === "open" && previous && !previous.error && now - previous.fetchedAtMs < QUOTA_FRESH_MS) return;
      if (reason === "background" && !get().booted) return;
      if (reason === "background" && previous) {
        // Asking Antigravity costs an idle session a `/usage` request, so do it less often.
        const interval = harness === "antigravity" ? 300_000 : QUOTA_FRESH_MS;
        if (now - Math.max(previous.fetchedAtMs, previous.triedAtMs ?? 0) < interval) return;
      }
      const epoch = (usageEpoch.get(harness) ?? 0) + 1;
      usageEpoch.set(harness, epoch);
      const update = (change: Partial<HarnessQuota>) => set((state) => {
        if (usageEpoch.get(harness) !== epoch) return state;
        return {
          harnessUsage: {
            ...state.harnessUsage,
            [harness]: { windows: [], fetchedAtMs: 0, ...state.harnessUsage[harness], ...change },
          },
        };
      });
      usageInFlight.add(harness);
      if (reason === "force") usageForceInFlight.add(harness);
      update({ loading: true, triedAtMs: now });
      try {
        const usage = await bridge.harnessUsage(harness, reason === "force");
        if (usageEpoch.get(harness) !== epoch) return;
        const fetchedAtMs = Date.now();
        const infoGroups = harnessUsageToInfoGroups(usage);
        update({
          windows: harnessUsageToWindows(harness, usage, fetchedAtMs),
          infoGroups: infoGroups.length ? infoGroups : undefined,
          fetchedAtMs,
          loading: false,
          error: undefined,
        });
        saveHarnessUsage(get().harnessUsage);
      } catch (error) {
        if (usageEpoch.get(harness) !== epoch) return;
        update({ loading: false, error: errorText(error) });
      } finally {
        if (usageEpoch.get(harness) === epoch) {
          usageInFlight.delete(harness);
          usageForceInFlight.delete(harness);
        }
      }
    },

    handleHarnessAuthChanged: async (harness, generation) => {
      if (generation !== undefined) {
        const previousGen = harnessAuthGen.get(harness) ?? 0;
        if (generation <= previousGen) return;
        harnessAuthGen.set(harness, generation);
      }
      void refreshAffectedHarnessCatalog(harness);
      const idleTabsToStop: { id: string; harness: HarnessId }[] = [];
      const idleSidesToStop: { processId: string; harness: HarnessId }[] = [];

      set((state) => {
        let tabs = state.tabs;
        let tabsChanged = false;
        let sideChats = state.sideChats;
        let sideChatsChanged = false;

        for (const [tabId, tab] of Object.entries(state.tabs)) {
          if (tab.harness !== harness || !tab.live) continue;
          const isIdle =
            tab.chat.status === "idle" &&
            tab.chat.pending.length === 0 &&
            tab.injectedPrompts.length === 0;
          const isRunning =
            tab.chat.status === "running" ||
            tab.chat.pending.length > 0 ||
            tab.injectedPrompts.length > 0;
          if (isIdle) {
            idleTabsToStop.push({ id: tabId, harness: tab.harness });
            if (!tabsChanged) {
              tabs = { ...state.tabs };
              tabsChanged = true;
            }
            tabs[tabId] = {
              ...tab,
              live: false,
              authStale: false,
              lastQuotaOrAuthError: false,
            };
          } else if (isRunning && !tab.authStale) {
            if (!tabsChanged) {
              tabs = { ...state.tabs };
              tabsChanged = true;
            }
            tabs[tabId] = { ...tab, authStale: true };
          }
        }

        for (const [mainId, panel] of Object.entries(state.sideChats)) {
          const mainTab = state.tabs[mainId];
          if (!mainTab || mainTab.harness !== harness) continue;
          let panelChanged = false;
          const nextThreads = panel.threads.map((thread) => {
            if (!thread.live) return thread;
            const isIdle = thread.chat.status === "idle" && thread.chat.pending.length === 0;
            const isRunning = thread.chat.status === "running" || thread.chat.pending.length > 0;
            if (isIdle) {
              idleSidesToStop.push({
                processId: sideChatProcessId(mainId, thread.id),
                harness: mainTab.harness,
              });
              panelChanged = true;
              return { ...thread, live: false, acpReady: false, authStale: false };
            }
            if (isRunning && !thread.authStale) {
              panelChanged = true;
              return { ...thread, authStale: true };
            }
            return thread;
          });
          if (panelChanged) {
            if (!sideChatsChanged) {
              sideChats = { ...state.sideChats };
              sideChatsChanged = true;
            }
            sideChats[mainId] = { ...panel, threads: nextThreads };
          }
        }

        return {
          ...(tabsChanged ? { tabs } : {}),
          ...(sideChatsChanged ? { sideChats } : {}),
        };
      });

      const stopPromises = [
        ...idleTabsToStop.map((item) => stopProcessForAuthRecycle(item.id, item.harness)),
        ...idleSidesToStop.map((item) => stopProcessForAuthRecycle(item.processId, item.harness)),
      ];
      await Promise.allSettled(stopPromises);

      // Invalidate any stale in-flight quota fetch for the previous account before refreshing.
      usageEpoch.set(harness, (usageEpoch.get(harness) ?? 0) + 1);
      usageInFlight.delete(harness);
      usageForceInFlight.delete(harness);

      const latest = get();
      if (harness === "claude") {
        if (latest.guardEnabled === true && !activeProviderProfile(latest.provider)) {
          void latest.refreshHarnessUsage("claude", "force");
        } else if (latest.guardEnabled === false) {
          void latest.checkAuth(latest.welcomeTab.cwd);
        }
      } else {
        if (hasCapability(harness, "quota")) {
          void latest.refreshHarnessUsage(harness, "force");
        }
      }
    },

    setGuardEnabled: async (enabled) => {
      if (get().switchingGuard || get().guardEnabled === enabled) return;
      set({ switchingGuard: true });
      try {
        await bridge.setClaudeGuardEnabled(enabled);
        set((state) => {
          let nextUpdateResults = state.harnessUpdateResults;
          if (nextUpdateResults.claude !== undefined) {
            nextUpdateResults = { ...nextUpdateResults };
            delete nextUpdateResults.claude;
          }
          return {
            guardEnabled: enabled, guard: null, guardReceivedAt: 0,
            localClaudeBin: undefined, cliVersion: null, authLoggedIn: null, authMethod: null,
            lastInit: null,
            ...(nextUpdateResults !== state.harnessUpdateResults
              ? { harnessUpdateResults: nextUpdateResults }
              : {}),
            tabs: Object.fromEntries(Object.entries(state.tabs).map(([id, tab]) => [
              id, tab.harness === "claude" && tab.chat.init
                ? { ...tab, chat: { ...tab.chat, init: undefined } } : tab,
            ])),
          };
        });
      } catch (error) {
        get().showToast(errorText(error), "warn");
        return;
      } finally {
        set({ switchingGuard: false });
      }
      if (enabled) await get().refreshGuard();
      else await get().refreshLocalClaude();
      void get().refreshProvider();
      void get().refreshSessions();
      void get().refreshExtensions();
    },

    refreshLocalClaude: async () => {
      if (get().guardEnabled !== false) return;
      try {
        const path = await bridge.localClaudeBin();
        if (get().guardEnabled !== false || get().switchingGuard) return;
        set({ localClaudeBin: path });
        if (path) {
          await Promise.all([
            get().refreshCliVersion(),
            get().checkAuth(get().welcomeTab.cwd),
            get().refreshProvider(),
          ]);
        } else {
          set({ cliVersion: null, authLoggedIn: null, authMethod: null });
          void get().refreshProvider();
        }
      } catch (error) {
        get().showToast(msg("无法检测 Claude Code CLI：{error}", { error: errorText(error) }), "warn");
      }
    },

    refreshGuard: async () => {
      if (get().guardEnabled !== true) return;
      try {
        const status = await bridge.guardStatus();
        if (get().guardEnabled !== true || get().switchingGuard) return;
        const wasReady = get().guard?.canLaunch === true;
        set({ guard: status, guardReceivedAt: Date.now() });
        if (!wasReady && status.canLaunch) void get().checkAuth(get().welcomeTab.cwd);
        maybeCheckClaudeUpdateOnGuardReady(wasReady, status);
        if (status.reachable) {
          void get().refreshCliVersion();
        } else {
          set({ cliVersion: null });
        }
      } catch {
        if (get().guardEnabled === true) set({ guard: null, cliVersion: null });
      }
    },

    refreshCliVersion: async (cwd) => {
      const guardEnabled = get().guardEnabled;
      if (guardEnabled !== false && !get().guard?.reachable) {
        set({ cliVersion: null });
        return;
      }
      const activeId = get().activeTabId;
      const targetCwd =
        cwd !== undefined
          ? (cwd ?? "")
          : (activeId
              ? get().tabs[activeId]?.cwd ?? ""
              : get().welcomeTab.cwd || get().recentProjects[0] || "");
      try {
        const version = await bridge.cliVersion(targetCwd);
        if (get().guardEnabled === guardEnabled && !get().switchingGuard) set({ cliVersion: version });
      } catch {
        // preserve existing cliVersion on transient errors
      }
    },

    refreshSessions: async () => {
      try {
        const sessions = (await bridge.listSessions()).filter(s=>!routerPath(s.cwd)).map((session) => ({ ...session, harness: "claude" as const }));
        set((state) => {
          const autoCwd = !state.welcomeTab.cwd
            ? resolveDefaultWelcomeCwd(
                state.recentProjects,
                state.workspace,
                sessions,
              )
            : "";
          return {
            sessions: [...sessions, ...state.sessions.filter((item) => isAcp(item.harness))],
            // Only restored Claude history requires a matching local session. ACP can resume by ID.
            tabs: clearTaskReminders(state, (tab) =>
              tab.harness === "claude" && !!tab.task?.restored && !tab.live && !!tab.chat.sessionId &&
              !tab.chat.items.length && !sessions.some((session) => session.id === tab.chat.sessionId)
            ),
            sessionsLoaded: state.sessionsLoaded.claude
              ? state.sessionsLoaded
              : { ...state.sessionsLoaded, claude: true },
            ...(autoCwd
              ? {
                  welcomeTab: {
                    ...state.welcomeTab,
                    cwd: autoCwd,
                    projectName: projectNameOf(autoCwd),
                    chat: { ...state.welcomeTab.chat, cwd: autoCwd },
                  },
                }
              : {}),
          };
        });
      } catch {
        set((state) => ({ sessions: state.sessions.filter((item) => isAcp(item.harness)) }));
      }
    },

    refreshHarnessStatus: async (catalogRefresh, cwd) => {
      const initial = !get().booted;
      await Promise.allSettled(BUILTINS.filter(h => isAcp(h.id)).map(async ({ id, protocol }) => {
        const previous = get().harnessStatuses[id];
        const status = await bridge.harnessStatus(id);
        if (status.id !== id) return;
        set((state) => ({ harnessStatuses: { ...state.harnessStatuses, [id]: status } }));
        if (!status.installed) {
          set((state) => (
            state.sessionsLoaded[id]
              ? state
              : { sessionsLoaded: { ...state.sessionsLoaded, [id]: true } }
          ));
          return;
        }
        if (id === "codex") void refreshCodexSessions();
        // Do not wait for unrelated CLI version probes on cold startup.
        if (initial && protocol === "acp") {
          acpListLastRun = Date.now();
          refreshAcpHistoryOnce(id);
        }
        const versionChanged = previous?.installed && (
          normalizeCliVersion(previous.version) !== normalizeCliVersion(status.version) || previous.binPath !== status.binPath
        );
        if (catalogRefresh === "force") {
          await refreshAffectedHarnessCatalog(id);
        } else if (versionChanged || previous?.installed === false) {
          void refreshAffectedHarnessCatalog(id);
        } else if (catalogRefresh === "startup" && !startupCatalogRefreshes.has(id)) {
          startupCatalogRefreshes.add(id);
          void get().refreshHarnessModels(id, true, get().booted ? undefined : cwd);
        } else if (!previous) {
          void get().refreshHarnessModels(id, false, cwd);
        }
      }));
      if (!initial) scheduleAcpList();
    },

    checkHarnessUpdates: async (harnesses, opts) => {
      harnessUpdateCheckDepth += 1;
      set({ harnessUpdateChecking: true });
      try {
        const results = await bridge.harnessCheckUpdates(harnesses);
        set((state) => {
          const nextUpdates = { ...state.harnessUpdates };
          let nextDismissed = state.dismissedUpdates;
          let dismissedChanged = false;
          for (const item of results) {
            nextUpdates[item.id] = item;
            if (opts?.manual && item.updateAvailable && nextDismissed[item.id] !== undefined) {
              if (!dismissedChanged) {
                nextDismissed = { ...nextDismissed };
                dismissedChanged = true;
              }
              delete nextDismissed[item.id];
            }
          }
          if (dismissedChanged) saveDismissedUpdates(nextDismissed);
          return {
            harnessUpdates: nextUpdates,
            ...(dismissedChanged ? { dismissedUpdates: nextDismissed } : {}),
          };
        });
        if (opts?.manual) {
          const anyAvailable = results.some((item) => item.updateAvailable);
          if (!anyAvailable) {
            const firstError = results.find((item) => item.error)?.error;
            if (firstError) {
              get().showToast(firstError, "warn");
            } else {
              get().showToast(msg("当前已是最新版本"), "info");
            }
          }
        }
        return results;
      } catch (error) {
        if (opts?.manual) {
          get().showToast(errorText(error), "warn");
        }
        return [];
      } finally {
        harnessUpdateCheckDepth = Math.max(0, harnessUpdateCheckDepth - 1);
        set({ harnessUpdateChecking: harnessUpdateCheckDepth > 0 });
      }
    },

    runHarnessUpdate: async (id, options) => {
      if (get().harnessUpdating[id]) {
        const existingPromise = harnessUpdateInFlight.get(id);
        if (existingPromise) return existingPromise;
        return {
          id,
          success: false,
          previousVersion: get().harnessUpdates[id]?.currentVersion ?? null,
          newVersion: null,
          message: msg("正在更新中"),
        };
      }
      const targetVersion = get().harnessUpdates[id]?.latestVersion ?? null;
      const runOptions = {
        ...(targetVersion ? { targetVersion } : {}),
        ...(options?.bypassGuard ? { bypassGuard: true } : {}),
        ...(options?.noTimeout ? { noTimeout: true } : {}),
      };
      const hasRunOptions = Object.keys(runOptions).length > 0;
      const task = (async (): Promise<HarnessUpdateResult> => {
        set((state) => {
          const nextResults = { ...state.harnessUpdateResults };
          delete nextResults[id];
          const nextProgress = { ...state.harnessUpdateProgress };
          delete nextProgress[id];
          return {
            harnessUpdating: { ...state.harnessUpdating, [id]: true },
            harnessUpdateProgress: nextProgress,
            harnessUpdateResults: nextResults,
          };
        });
        try {
          const result = hasRunOptions
            ? await bridge.harnessRunUpdate(id, runOptions)
            : await bridge.harnessRunUpdate(id);
          if (result.success) {
            set((state) => {
              const prev = state.harnessUpdates[id];
              const nextVersion = result.newVersion ?? prev?.latestVersion ?? null;
              const nextUpdates = prev
                ? {
                    ...state.harnessUpdates,
                    [id]: {
                      ...prev,
                      currentVersion: nextVersion,
                      updateAvailable: false,
                      error: null,
                    },
                  }
                : state.harnessUpdates;
              let nextDismissed = state.dismissedUpdates;
              if (nextDismissed[id] !== undefined) {
                nextDismissed = { ...nextDismissed };
                delete nextDismissed[id];
                saveDismissedUpdates(nextDismissed);
              }
              return {
                harnessUpdates: nextUpdates,
                harnessUpdateResults: { ...state.harnessUpdateResults, [id]: result },
                ...(nextDismissed !== state.dismissedUpdates ? { dismissedUpdates: nextDismissed } : {}),
              };
            });
            if (id === "claude") {
              await get().refreshCliVersion();
            } else if (!isPluginId(id)) {
              await get().refreshHarnessStatus();
            }
          } else {
            set((state) => ({
              harnessUpdateResults: { ...state.harnessUpdateResults, [id]: result },
            }));
          }
          return result;
        } catch (error) {
          const failureResult: HarnessUpdateResult = {
            id,
            success: false,
            previousVersion: get().harnessUpdates[id]?.currentVersion ?? null,
            newVersion: null,
            message: errorText(error),
          };
          set((state) => ({
            harnessUpdateResults: { ...state.harnessUpdateResults, [id]: failureResult },
          }));
          return failureResult;
        } finally {
          harnessUpdateInFlight.delete(id);
          set((state) => {
            const nextUpdating = { ...state.harnessUpdating };
            delete nextUpdating[id];
            const nextProgress = { ...state.harnessUpdateProgress };
            delete nextProgress[id];
            return {
              harnessUpdating: nextUpdating,
              harnessUpdateProgress: nextProgress,
            };
          });
        }
      })();
      harnessUpdateInFlight.set(id, task);
      return task;
    },

    runAllHarnessUpdates: async (ids) => {
      const state = get();
      const candidates = ids ?? (Object.keys(state.harnessUpdates) as HarnessId[]);
      const targets = [...new Set(candidates)].filter((id) => {
        const item = state.harnessUpdates[id];
        return Boolean(
          item?.installed &&
            item.updateAvailable &&
            item.canUpdate !== false &&
            !state.harnessUpdating[id],
        );
      });
      for (const id of targets) {
        if (get().harnessUpdating[id]) continue;
        await get().runHarnessUpdate(id);
      }
    },

    loadHarnessChangelog: async (id, targetVersion) => {
      const normalizedTarget = targetVersion ?? null;
      const existing = get().harnessChangelogs[id];
      if (existing?.loading) return;
      const effectiveTarget =
        normalizedTarget ?? get().harnessUpdates[id]?.latestVersion ?? existing?.data?.version ?? null;
      if (existing?.data && !existing.data.error && existing.targetVersion === effectiveTarget) {
        return;
      }
      set((state) => ({
        harnessChangelogs: {
          ...state.harnessChangelogs,
          [id]: { loading: true, targetVersion: normalizedTarget },
        },
      }));
      try {
        const data = await bridge.harnessChangelog(id, targetVersion);
        set((state) => ({
          harnessChangelogs: {
            ...state.harnessChangelogs,
            [id]: {
              loading: false,
              targetVersion: normalizedTarget ?? data.version ?? null,
              data,
            },
          },
        }));
      } catch (error) {
        set((state) => ({
          harnessChangelogs: {
            ...state.harnessChangelogs,
            [id]: {
              loading: false,
              targetVersion: normalizedTarget,
              data: {
                id,
                version: normalizedTarget,
                notes: null,
                releaseUrl: state.harnessUpdates[id]?.releaseUrl ?? "",
                error: errorText(error),
              },
            },
          },
        }));
      }
    },

    dismissHarnessUpdates: (ids) => {
      if (ids.length === 0) return;
      set((state) => {
        let next: DismissedUpdates | null = null;
        for (const id of ids) {
          const latestVersion = state.harnessUpdates[id]?.latestVersion;
          if (!latestVersion || state.dismissedUpdates[id] === latestVersion) continue;
          if (!next) next = { ...state.dismissedUpdates };
          next[id] = latestVersion;
        }
        if (!next) return {};
        saveDismissedUpdates(next);
        return { dismissedUpdates: next };
      });
    },

    clearHarnessUpdateResult: (id) => {
      set((state) => {
        if (!(id in state.harnessUpdateResults)) return {};
        const next = { ...state.harnessUpdateResults };
        delete next[id];
        return { harnessUpdateResults: next };
      });
    },

    refreshEnvironments: async () => {
      if (get().detectingHarnesses) return;
      set({ detectingHarnesses: true });
      refreshPlugins();
      try {
        const mode = get().guardEnabled;
        await Promise.allSettled([
          get().refreshHarnessStatus("force"),
          mode === true ? get().refreshGuard() : mode === false ? get().refreshLocalClaude() : Promise.resolve(),
        ]);
        chooseWelcomeHarness();
      } finally {
        set({ detectingHarnesses: false });
      }
    },

    refreshHarnessModels: async (harness, force = false, cwd = activeCatalogTab(get()).cwd) => {
      if (!hasCliCatalog(harness) || get().harnessStatuses[harness]?.installed === false) return;
      const refresh = catalogRefreshState(harness, cwd);
      const statusVersion = get().harnessStatuses[harness]?.version;
      const version = normalizeCliVersion(statusVersion);
      const { revision, pending } = refresh;
      if (pending) {
        if (pending.revision === revision && pending.version === version) return pending.promise;
        await pending.promise;
        return get().refreshHarnessModels(harness, true, cwd);
      }

      const existing = getHarnessCatalogEntry(get().harnessCatalog, harness, cwd);
      const cachedVersion = normalizeCliVersion(existing?.agentVersion);
      const versionChanged = Boolean(version && cachedVersion && version !== cachedVersion);
      const alreadyTried = refresh.lastAttempt?.revision === revision && refresh.lastAttempt.version === version;
      const needsRefresh = revision > (refresh.lastAttempt?.revision ?? 0) || versionChanged;
      if (!force && existing?.modelCapabilities && (!needsRefresh || alreadyTried)) {
        if (refresh.cwd !== undefined && !refresh.watching && bridge.watchHarnessCatalog) {
          refresh.watching = true;
          void bridge.watchHarnessCatalog(harness, refresh.cwd).catch(() => { refresh.watching = false; });
        }
        if (!findAcpConfigOption(existing.configOptions, "model")?.options.length && existing.modelCapabilities.length) {
          set((state) => {
            const entry = harnessCatalogFromResponse(state, harness, existing, {
              models: existing.modelCapabilities!, defaultMode: existing.defaultMode, defaultModel: existing.defaultModel,
            }, existing.agentVersion, existing.updatedAtMs);
            const harnessCatalog = withHarnessCatalogEntry(state.harnessCatalog, harness, cwd, entry);
            saveHarnessCatalog(harnessCatalog);
            return { harnessCatalog };
          });
        }
        return;
      }

      const promise = Promise.resolve().then(async () => {
        try {
          if (refresh.revision !== revision || normalizeCliVersion(get().harnessStatuses[harness]?.version) !== version) return;
          const result = usesDiscoveredCatalog(harness)
            ? await bridge.harnessCatalog(harness, isWorkspaceCatalogHarness(harness) ? refresh.cwd : undefined)
            : { models: await bridge.harnessModels(harness) };
          if (refresh.cwd !== undefined) refresh.watching = true;
          if (refresh.revision !== revision || normalizeCliVersion(get().harnessStatuses[harness]?.version) !== version) return;
          if (!usesDiscoveredCatalog(harness) && !result.models.length) return;
          set((state) => {
            const previous = getHarnessCatalogEntry(state.harnessCatalog, harness, cwd);
            const entry = harnessCatalogFromResponse(state, harness, previous, result, statusVersion ?? previous?.agentVersion, Date.now());
            const harnessCatalog = withHarnessCatalogEntry(state.harnessCatalog, harness, cwd, entry);
            saveHarnessCatalog(harnessCatalog);
            return { harnessCatalog };
          });
        } catch {
          // Keep the last successful catalog when the CLI cannot be queried.
        } finally {
          refresh.lastAttempt = { revision, version };
          refresh.pending = undefined;
        }
      });
      refresh.pending = { revision, version, promise };
      return promise;
    },

    setHarness: (harness) => {
      const state = get();
      const tab = state.activeTabId ? state.tabs[state.activeTabId] : state.welcomeTab;
      if (!tab || !isUntouchedNewChat(tab)) return;
      const panel = state.sideChats[tab.id];
      if (tab.harness !== harness && panel) {
        if (panel.threads.some(t => t.live || t.chat.sessionId || t.chat.items.length || t.acpSessionId)) {
          get().showToast(msg("请先关闭已有侧边会话，或新建对话切换运行环境"), "warn");
          return;
        }
        const threads = panel.threads.map(t => ({
          ...t, model: undefined, effort: undefined, chat: createChatState({ cwd: tab.cwd, harness }),
        }));
        set({ sideChats: { ...state.sideChats, [tab.id]: { ...panel, threads } } });
      }
      recentHarness = harness;
      saveRecentHarness(harness);
      set({ needsHarnessChoice: false });
      const update = (t: TabState): TabState => ({ ...t, harness, acpConfig: freshAcpConfig(state.acpDefaults, harness), chat: { ...t.chat, harness, acp: undefined } });
      if (state.activeTabId) set((s) => withTab(s, state.activeTabId!, update));
      else set((s) => ({ welcomeTab: update(s.welcomeTab) }));
    },

    setAcpDefault: (harness, configId, value) => {
      set((state) => {
        const catalog = getHarnessCatalogEntry(state.harnessCatalog, harness, activeCatalogTab(state).cwd);
        const effectiveOptions = resolveEffectiveAcpOptions({
          harness,
          live: false,
          catalogConfigOptions: catalog?.configOptions,
          modelCapabilities: catalog?.modelCapabilities,
          defaults: state.acpDefaults[harness],
          defaultMode: catalog?.defaultMode,
        }).options;
        const modelOption = findAcpConfigOption(effectiveOptions, "model");
        const thoughtOption = findAcpConfigOption(effectiveOptions, "thought_level");
        const modelId = modelOption?.id ?? "model";
        const thoughtId = thoughtOption?.id ?? "thought_level";
        if (harness === "kimi" && (configId === "mode" || configId === findAcpConfigOption(effectiveOptions, "mode")?.id)) return state;
        const values = { ...state.acpDefaults[harness] };
        let acpModelThoughts = state.acpModelThoughts;

        if (value === null) delete values[configId];
        else values[configId] = value;

        if (configId === thoughtId && value !== null) {
          const activeModel = values[modelId] ?? modelOption?.currentValue;
          if (activeModel) {
            acpModelThoughts = {
              ...acpModelThoughts,
              [harness]: { ...(acpModelThoughts[harness] ?? {}), [activeModel]: value },
            };
            saveAcpModelThoughts(acpModelThoughts);
          }
        } else if (configId === modelId) {
          const targetModel = value ?? modelOption?.currentValue;
          if (targetModel) {
            const targetChoice = modelOption?.options.find((o) => o.value === targetModel);
            const supported = findModelThoughtLevels({
              modelValue: targetModel,
              modelName: targetChoice?.name,
              modelCapabilities: catalog?.modelCapabilities,
              thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
            });
            const remembered = acpModelThoughts[harness]?.[targetModel];
            if (supported !== null) {
              if (supported.length === 0) {
                clearAcpThought(values, thoughtId);
              } else {
                const candidate = remembered ?? (usesDiscoveredCatalog(harness) ? undefined : values[thoughtId]);
                if (usesDiscoveredCatalog(harness)) clearAcpThought(values, thoughtId);
                if (candidate) {
                  const clamped = clampThoughtLevel(candidate, supported, thoughtOption?.currentValue);
                  if (clamped) values[thoughtId] = clamped;
                }
              }
            } else if (usesDiscoveredCatalog(harness)) {
              clearAcpThought(values, thoughtId);
            } else if (remembered) {
              values[thoughtId] = remembered;
            }
          } else if (usesDiscoveredCatalog(harness)) {
            clearAcpThought(values, thoughtId);
          }
        }

        const acpDefaults = { ...state.acpDefaults, [harness]: values };
        saveAcpDefaults(acpDefaults);
        if (state.welcomeTab.harness !== harness) return { acpDefaults, acpModelThoughts };
        const acpConfig = { ...state.welcomeTab.acpConfig };
        if (value === null) delete acpConfig[configId];
        else acpConfig[configId] = value;
        if (configId === modelId) {
          clearAcpThought(acpConfig, thoughtId);
          if (values[thoughtId]) acpConfig[thoughtId] = values[thoughtId];
        }
        return { acpDefaults, acpModelThoughts, welcomeTab: { ...state.welcomeTab, acpConfig } };
      });
    },

    setAcpConfig: async (configId, value) => {
      const state = get();
      const tabId = state.activeTabId;
      const tab = tabId ? state.tabs[tabId] : state.welcomeTab;
      if (!tab || !isAcp(tab.harness)) return;
      const harness = tab.harness;
      const catalog = getHarnessCatalogEntry(state.harnessCatalog, harness, tab.cwd);
      const {
        options: acpOptions,
        liveHasModel,
        liveHasThought,
      } = resolveEffectiveAcpOptions({
        harness,
        live: Boolean(tab.live),
        liveOptions: tab.chat.acp?.configOptions,
        catalogConfigOptions: catalog?.configOptions,
        modelCapabilities: catalog?.modelCapabilities,
        defaults: state.acpDefaults[harness],
        defaultMode: catalog?.defaultMode,
      });
      const modelOption = findAcpConfigOption(acpOptions, "model");
      const thoughtOption = findAcpConfigOption(acpOptions, "thought_level");
      const modeOption = findAcpConfigOption(acpOptions, "mode");
      const modelId = modelOption?.id ?? "model";
      const thoughtId = thoughtOption?.id ?? "thought_level";
      const modeId = modeOption?.id ?? "mode";
      const isModelChange = configId === modelId;
      const isThoughtChange = configId === thoughtId;
      const isModeChange = configId === modeId || (harness === "kimi" && configId === "mode");

      if (harness === "kimi" && isModeChange && value === "") {
        if (tab.live) return;
        const reset = (target: TabState): TabState => {
          const acpConfig = { ...target.acpConfig };
          delete acpConfig[modeId];
          delete acpConfig.mode;
          return { ...target, acpConfig };
        };
        if (tabId) set((s) => withTab(s, tabId, reset));
        else set((s) => ({ welcomeTab: reset(s.welcomeTab) }));
        return;
      }
      if (isModelChange && !hasCapability(harness, "model.switch")) return;
      const targetTurbo = harness === "antigravity" && isModeChange && value === ACP_TURBO_MODE;
      const currentlyTurbo = tab.live
        ? Boolean(tab.acpSkipPermissions)
        : tab.acpConfig[modeId] === ACP_TURBO_MODE;

      // Main Codex permission changes reconnect; Antigravity Turbo is a launch option.
      if (tabId && tab.live && isModeChange && !isPluginId(harness) && (harness === "codex" || targetTurbo !== currentlyTurbo)) {
        const isBusy =
          tab.chat.status === "running" ||
          tab.chat.status === "starting" ||
          tab.injectedPrompts.length > 0 ||
          tab.chat.pending.length > 0;
        if (isBusy || modeSwitchInFlight.has(tabId)) return;

        modeSwitchInFlight.add(tabId);
        set((s) => ({ switchingModeTabs: { ...s.switchingModeTabs, [tabId]: true } }));

        const previousConfig = { ...tab.acpConfig };
        const previousSkip = Boolean(tab.acpSkipPermissions);
        const liveMergedConfig: Record<string, string> = { ...tab.acpConfig };
        if (liveHasModel && modelOption?.currentValue) liveMergedConfig[modelId] = modelOption.currentValue;
        if (liveHasThought && thoughtOption?.currentValue) liveMergedConfig[thoughtId] = thoughtOption.currentValue;
        liveMergedConfig[modeId] = value;

        try {
          const stopped = harness === "codex" ? await get().stopProcess(tabId) : await bridge.acpStopWait(tabId);
          if (!stopped) {
            notice(tabId, msg("会话进程尚未退出，暂无法切换权限模式"), "warn");
            return;
          }

          flushEvents();
          const latestTab = get().tabs[tabId];
          if (!latestTab) return;
          const latestCatalog = getHarnessCatalogEntry(get().harnessCatalog, harness, latestTab.cwd);
          const selectedModel = liveMergedConfig[modelId] ?? modelOption?.currentValue;
          const modelChoice = modelOption?.options.find((o) => o.value === selectedModel);
          const supportedLevels = findModelThoughtLevels({
            modelValue: selectedModel,
            modelName: modelChoice?.name,
            modelCapabilities: latestCatalog?.modelCapabilities,
            thoughtLevelsByModel: latestCatalog?.thoughtLevelsByModel,
          });
          const resumeSessionId = latestTab.chat.sessionId ? nativeSessionId(harness, latestTab.chat.sessionId) : null;

          set(s => withTab(s, tabId, t => ({
            ...t, live: true, restoring: true, acpConfig: liveMergedConfig, acpSkipPermissions: targetTurbo,
            chat: reduceChat(t.chat, { kind: "local_status", status: "starting" }, Date.now()),
          })));
          await bridge.acpStart({
            tabId,
            harness,
            cwd: latestTab.cwd,
            resumeSessionId,
            resumeWithoutReplay: Boolean(resumeSessionId),
            dangerouslySkipPermissions: targetTurbo,
            initialConfig: orderAcpInitialConfig(liveMergedConfig, supportedLevels),
          });
          if (harness === "antigravity") get().setAcpDefault(harness, modeId, value);
        } catch (error) {
          set((s) =>
            withTab(s, tabId, (t) => ({
              ...t,
              live: false,
              restoring: false,
              acpConfig: previousConfig,
              acpSkipPermissions: previousSkip,
            })),
          );
          dispatchLocal(tabId, { kind: "local_status", status: "idle" });
          notice(tabId, msg("切换权限模式失败：{error}", { error: errorText(error) }), "warn");
        } finally {
          modeSwitchInFlight.delete(tabId);
          set((s) => {
            if (!(tabId in s.switchingModeTabs)) return {};
            const next = { ...s.switchingModeTabs };
            delete next[tabId];
            return { switchingModeTabs: next };
          });
        }
        return;
      }

      if (tabId && tab.live && isModeChange && currentlyTurbo && targetTurbo) {
        return;
      }

      const previousConfig = { ...tab.acpConfig };
      let acpModelThoughts = state.acpModelThoughts;
      let nextThoughtToApply: string | undefined;
      let clearThought = false;
      let supportedLevels: string[] | null = null;
      let deferToServerDefaultThought = false;

      if (isThoughtChange) {
        const currentModel = liveHasModel
          ? (modelOption?.currentValue ?? tab.acpConfig[modelId])
          : (tab.acpConfig[modelId] ?? modelOption?.currentValue);
        if (currentModel) {
          acpModelThoughts = {
            ...acpModelThoughts,
            [harness]: { ...(acpModelThoughts[harness] ?? {}), [currentModel]: value },
          };
          saveAcpModelThoughts(acpModelThoughts);
        }
      } else if (isModelChange) {
        const targetChoice = modelOption?.options.find((o) => o.value === value);
        supportedLevels = findModelThoughtLevels({
          modelValue: value,
          modelName: targetChoice?.name,
          modelCapabilities: catalog?.modelCapabilities,
          thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
        });
        const remembered = acpModelThoughts[harness]?.[value];
        const currentThought = liveHasThought
          ? (thoughtOption?.currentValue ?? tab.acpConfig[thoughtId])
          : (tab.acpConfig[thoughtId] ?? thoughtOption?.currentValue);
        deferToServerDefaultThought = Boolean(tabId && tab.live && harness === "antigravity" && !remembered);

        if (usesDiscoveredCatalog(harness)) {
          clearThought = true;
          if (remembered && supportedLevels?.includes(remembered)) nextThoughtToApply = remembered;
        } else if (supportedLevels !== null) {
          if (supportedLevels.length === 0) {
            clearThought = true;
          } else if (!deferToServerDefaultThought) {
            nextThoughtToApply = clampThoughtLevel(
              remembered ?? currentThought,
              supportedLevels,
              thoughtOption?.currentValue,
            );
          }
        } else if (remembered) {
          nextThoughtToApply = remembered;
        }
      }

      const nextHarnessDefaults = { ...state.acpDefaults[harness], [configId]: value };
      const targetSupportsFast = isModelChange
        ? findModelSupportsFast({
            modelValue: value,
            modelName: modelOption?.options.find((o) => o.value === value)?.name,
            modelCapabilities: catalog?.modelCapabilities,
          })
        : null;
      const fastOptionId = findAcpConfigOption(acpOptions, "service_tier")?.id ?? "service_tier";
      if (isModelChange) {
        if (clearThought) clearAcpThought(nextHarnessDefaults, thoughtId);
        if (nextThoughtToApply !== undefined) nextHarnessDefaults[thoughtId] = nextThoughtToApply;
        if (targetSupportsFast === false) {
          delete nextHarnessDefaults.service_tier;
          delete nextHarnessDefaults[fastOptionId];
        }
      }
      // Changing permissions in a chat must not enable automatic approval in a new project.
      const sessionOnly = (harness === "codex" && (isModeChange || configId === "collaboration")) ||
        ((harness === "kimi" || harness === "antigravity") && isModeChange);
      const acpDefaults = sessionOnly ? state.acpDefaults : { ...state.acpDefaults, [harness]: nextHarnessDefaults };
      saveAcpDefaults(acpDefaults);

      const update = (t: TabState): TabState => {
        const nextAcpConfig = { ...t.acpConfig, [configId]: value };
        if (isModelChange) {
          if (clearThought) clearAcpThought(nextAcpConfig, thoughtId);
          if (nextThoughtToApply !== undefined) nextAcpConfig[thoughtId] = nextThoughtToApply;
          if (targetSupportsFast === false) {
            delete nextAcpConfig.service_tier;
            delete nextAcpConfig[fastOptionId];
          }
        }
        return {
          ...t,
          acpConfig: nextAcpConfig,
          ...(!t.live && isModeChange && t.chat.acp ? {
            chat: { ...t.chat, acp: { ...t.chat.acp, configOptions: t.chat.acp.configOptions.map(option =>
              option.id === configId ? { ...option, currentValue: value } : option) } },
          } : {}),
        };
      };
      if (tabId) set((s) => ({ ...withTab(s, tabId, update), acpDefaults, acpModelThoughts }));
      else set((s) => ({ welcomeTab: update(s.welcomeTab), acpDefaults, acpModelThoughts }));

      if (tabId && tab.live) {
        const preparation = preparingMainPrompts.get(tabId);
        try {
          await bridge.acpSetConfig(tabId, configId, value);
          flushEvents();
          if (harness === "antigravity" && isModeChange && get().tabs[tabId]?.acpConfig[configId] === value) {
            get().setAcpDefault(harness, modeId, value);
          }
          if (isModelChange && deferToServerDefaultThought) {
            if (get().tabs[tabId]?.acpConfig[modelId] !== value) return;
            const latestOptions = get().tabs[tabId]?.chat.acp?.configOptions ?? [];
            const latestModel = findAcpConfigOption(latestOptions, "model");
            const latestThought = findAcpConfigOption(latestOptions, "thought_level");
            if (latestModel?.currentValue === value) {
              const serverThought = latestThought?.currentValue;
              const serverThoughtId = latestThought?.id ?? thoughtId;
              set((s) => {
                const updatedDefaults = { ...(s.acpDefaults[harness] ?? {}) };
                if (serverThought) updatedDefaults[serverThoughtId] = serverThought;
                else delete updatedDefaults[serverThoughtId];
                const nextDefaults = { ...s.acpDefaults, [harness]: updatedDefaults };
                saveAcpDefaults(nextDefaults);
                return {
                  ...withTab(s, tabId, (t) => {
                    const nextCfg = { ...t.acpConfig };
                    if (serverThought) nextCfg[serverThoughtId] = serverThought;
                    else delete nextCfg[serverThoughtId];
                    return { ...t, acpConfig: nextCfg };
                  }),
                  acpDefaults: nextDefaults,
                };
              });
            }
          } else if (isModelChange && nextThoughtToApply !== undefined) {
            if (get().tabs[tabId]?.acpConfig[modelId] !== value) return;
            const latestOptions = get().tabs[tabId]?.chat.acp?.configOptions ?? [];
            const latestModel = findAcpConfigOption(latestOptions, "model");
            const latestThought = findAcpConfigOption(latestOptions, "thought_level");
            if (latestModel?.currentValue === value) {
              if (
                latestThought &&
                latestThought.currentValue !== nextThoughtToApply &&
                latestThought.options.some((o) => o.value === nextThoughtToApply)
              ) {
                await bridge.acpSetConfig(tabId, latestThought.id, nextThoughtToApply).catch(() => undefined);
                flushEvents();
              }
            } else if (!usesDiscoveredCatalog(harness) && supportedLevels !== null && supportedLevels.includes(nextThoughtToApply)) {
              await bridge.acpSetConfig(tabId, thoughtId, nextThoughtToApply).catch(() => undefined);
              flushEvents();
            }
          }
        } catch (error) {
          const notRunning = (error as { code?: string })?.code === "not_running";
          if (notRunning && preparation?.cancelled && !preparation.dispatched) return;
          set((s) => withTab(s, tabId, (t) => {
            if (t.acpConfig[configId] !== value) return t;
            return { ...t, acpConfig: previousConfig };
          }));
          notice(tabId, msg("设置未生效：{error}", { error: errorText(error) }), "warn");
          const warning = get().tabs[tabId]?.chat.items.at(-1);
          if (notRunning && warning?.kind === "notice") preparation?.provisionalItems.add(warning);
        }
      } else if (harness === "antigravity" && isModeChange) {
        get().setAcpDefault(harness, modeId, value);
      }
    },

    answerQuestion: async (tabId, requestId, response, threadId) => {
      flushEvents();
      const tab = get().tabs[tabId];
      const thread = threadId ? get().sideChats[tabId]?.threads.find(item => item.id === threadId) : undefined;
      if (!tab || !(threadId ? thread?.live : tab.live)) return;
      const chat = threadId ? thread?.chat : tab.chat;
      const request = [...(chat?.pending ?? []), ...(chat?.acp?.optionalQuestions ?? [])].find(item => item.requestId === requestId);
      const question = request?.question;
      if (!request || !question || replies.has(request)) return;
      if (question.source === "claude") {
        const answers = response.action === "accept" ? Object.fromEntries(question.fields.map(field => {
          const value = response.content[field.id];
          return [field.id, Array.isArray(value) ? value.join(", ") : String(value ?? "")];
        })) : null;
        const decision: PermissionDecision = answers
          ? { behavior: "allow", updatedInput: { ...request.input, answers } }
          : { behavior: "deny", message: "用户未回答这些问题。" };
        if (!threadId) {
          await get().respond(requestId, decision, false, tabId);
          return;
        }
        replies.add(request);
        try {
          await bridge.respondPermission(sideChatProcessId(tabId, threadId), requestId, decision, false);
          flushEvents();
          const current = get().sideChats[tabId]?.threads.find(item => item.id === threadId)?.chat;
          if (current?.pending.includes(request)) {
            dispatchSideChatLocal(tabId, threadId, { kind: "local_resolve", requestId });
            if (!answers) dispatchSideChatLocal(tabId, threadId, { kind: "local_denied", toolUseId: request.toolUseId });
          }
        } catch (error) {
          replies.delete(request);
          get().showToast(msg("无法提交回答：{error}", { error: errorText(error) }), "error");
        }
        return;
      }
      if (question.source === "codex") {
        const answers = response.action === "accept" ? Object.fromEntries(question.fields.map(field =>
          [field.id, String(response.content[field.id] ?? "")])) : null;
        await get().answerCodex(tabId, requestId, answers, threadId);
        return;
      }
      replies.add(request);
      try {
        await bridge.acpAnswerForm(threadId ? sideChatProcessId(tabId, threadId) : tabId, requestId, response);
        flushEvents();
        const current = threadId ? get().sideChats[tabId]?.threads.find(item => item.id === threadId)?.chat : get().tabs[tabId]?.chat;
        if (!current?.pending.includes(request)) return;
        if (threadId) dispatchSideChatLocal(tabId, threadId, { kind: "local_resolve", requestId });
        else dispatchLocal(tabId, { kind: "local_resolve", requestId });
      } catch (error) {
        replies.delete(request);
        get().showToast(msg("无法提交回答：{error}", { error: errorText(error) }), "error");
      }
    },

    answerCodex: async (tabId, requestId, answers, threadId) => {
      flushEvents();
      const mainTab = get().tabs[tabId];
      const thread = threadId ? get().sideChats[tabId]?.threads.find((item) => item.id === threadId) : undefined;
      if (!mainTab || !(threadId ? thread?.live : mainTab.live)) return;
      const chat = threadId ? thread?.chat : mainTab.chat;
      if (!chat) return;
      const request = [...chat.pending, ...(chat.acp?.optionalQuestions ?? [])].find((item) => item.requestId === requestId);
      if (request?.question?.source !== "codex" || replies.has(request)) return;
      replies.add(request);
      const processId = threadId ? sideChatProcessId(tabId, threadId) : tabId;
      const followUp = Boolean(answers && request.question.asyncMessage && chat.status === "idle");
      const setIdle = () => {
        if (threadId) dispatchSideChatLocal(tabId, threadId, { kind: "local_status", status: "idle" });
        else dispatchLocal(tabId, { kind: "local_status", status: "idle" });
      };
      try {
        if (followUp) {
          if (threadId) {
            dispatchSideChatLocal(tabId, threadId, { kind: "local_status", status: "running" });
          } else {
            useApp.setState((state) => withTab(state, tabId, (tab) => ({
              ...tab,
              lastActiveAt: Date.now(),
              updatedAt: Date.now(),
              lastError: false,
              task: startTask(tab, Date.now()),
            })));
            dispatchLocal(tabId, { kind: "local_status", status: "running" });
            await triggerTurnStartCapture(tabId, msg("回答 Codex 提问"), `codex-answer-${requestId}`);
            if (cancelBeforeSend(tabId)) {
              replies.delete(request);
              return;
            }
          }
        }
        await bridge.codexAnswer(processId, requestId, answers, followUp);
      } catch (error) {
        replies.delete(request);
        const stillLive = threadId
          ? get().sideChats[tabId]?.threads.some((item) => item.id === threadId && item.live)
          : Boolean(get().tabs[tabId]?.live);
        if (stillLive && followUp) setIdle();
        if (stillLive) get().showToast(msg("无法提交 Codex 回答：{error}", { error: errorText(error) }), "error");
      }
    },

    respondAcp: async (requestId, optionId, target, threadId) => {
      flushEvents();
      const tabId = target ?? get().activeTabId;
      if (!tabId) return;
      const pending = threadId
        ? get().sideChats[tabId]?.threads.find((item) => item.id === threadId)?.chat.pending
        : get().tabs[tabId]?.chat.pending;
      const request = pending?.find((item) => item.requestId === requestId);
      if (!request || !request.acpOptions || replies.has(request)) return;
      replies.add(request);
      const processId = threadId ? sideChatProcessId(tabId, threadId) : tabId;
      const denied = optionId === null || Boolean(request.acpOptions?.find((o) => o.optionId === optionId)?.kind.startsWith("reject"));
      try {
        await bridge.acpRespondPermission(processId, requestId, optionId);
        const currentPending = threadId
          ? get().sideChats[tabId]?.threads.find((item) => item.id === threadId)?.chat.pending
          : get().tabs[tabId]?.chat.pending;
        if (!currentPending?.includes(request)) return;
        if (threadId) {
          if (denied && request.toolUseId) {
            set((state) => withSideChatThread(state, tabId, threadId, (thread) => ({
              ...thread,
              deniedToolIds: [...new Set([...(thread.deniedToolIds ?? []), request.toolUseId])],
            })));
          }
          dispatchSideChatLocal(tabId, threadId, { kind: "local_resolve", requestId });
          if (denied) {
            dispatchSideChatLocal(tabId, threadId, { kind: "local_denied", toolUseId: request.toolUseId });
          }
        } else {
          dispatchLocal(tabId, { kind: "local_resolve", requestId });
          if (denied) {
            dispatchLocal(tabId, { kind: "local_denied", toolUseId: request.toolUseId });
          }
        }
      } catch (error) {
        replies.delete(request);
        if (get().tasksOpen) get().showToast(errorText(error), "error");
        if (threadId) {
          dispatchSideChatLocal(tabId, threadId, {
            kind: "local_notice",
            level: "error",
            text: msg("无法回复权限请求：{error}", { error: errorText(error) }),
          });
        } else {
          notice(tabId, msg("无法回复权限请求：{error}", { error: errorText(error) }));
        }
      }
    },

    refreshExtensions: async (cwd) => {
      const targetCwd =
        cwd !== undefined
          ? cwd
          : (get().activeTabId
              ? get().tabs[get().activeTabId!]?.cwd ?? null
              : get().welcomeTab.cwd || null);
      try {
        const request = ++extensionsRequest;
        const snapshot = await bridge.listExtensions(targetCwd);
        if (request === extensionsRequest) set({ extensions: { ...snapshot, cwd: targetCwd } });
      } catch {
        // preserve existing extensions snapshot on transient errors
      }
    },

    checkAuth: async (cwd) => {
      const mode = get().guardEnabled;
      try {
        const status = await bridge.cliAuthStatus(cwd);
        if (mode !== get().guardEnabled || get().switchingGuard) return;
        const nextMethod = status.authMethod ?? null;
        let cacheToSave: Record<string, CachedModelInit> | null = null;
        set((state) => {
          const authChanged =
            (state.authLoggedIn === false && status.loggedIn) ||
            (state.authMethod !== null && state.authMethod !== nextMethod);
          if (!authChanged) {
            return { authLoggedIn: status.loggedIn, authMethod: nextMethod };
          }
          const sourceKey = claudeModelCacheKey(state.provider, state.guardEnabled);
          const prunedCache = pruneInitModelCacheEntry(state.initModelCache, sourceKey, null);
          const initModelCache = prunedCache ?? state.initModelCache;
          if (prunedCache) cacheToSave = prunedCache;
          const nextTabs = clearClaudeTabInit(state.tabs, true);
          const synced = syncUntouchedTabsForProvider(
            { ...state, tabs: nextTabs ?? state.tabs, initModelCache },
            state.provider,
            null,
            true,
          );
          return {
            authLoggedIn: status.loggedIn,
            authMethod: nextMethod,
            lastInit: null,
            ...(prunedCache ? { initModelCache } : {}),
            ...(nextTabs ? { tabs: nextTabs } : {}),
            ...synced,
          };
        });
        if (cacheToSave) saveInitModelCache(cacheToSave);
      } catch {
        if (mode === get().guardEnabled && !get().switchingGuard) set({ authLoggedIn: null });
      }
    },

    refreshProvider: async () => {
      try {
        const provider = await bridge.providerState();
        let cacheToSave: Record<string, CachedModelInit> | null = null;
        set((state) => {
          const prevFingerprint = state.provider ? providerConfigFingerprint(state.provider) : null;
          const nextFingerprint = providerConfigFingerprint(provider);
          const prevSourceKey = state.provider ? claudeModelCacheKey(state.provider, state.guardEnabled) : null;
          const nextSourceKey = claudeModelCacheKey(provider, state.guardEnabled);
          const configChanged =
            prevFingerprint !== null &&
            (prevFingerprint !== nextFingerprint || prevSourceKey !== nextSourceKey);
          const prunedCache = pruneInitModelCacheEntry(state.initModelCache, nextSourceKey, nextFingerprint);
          const initModelCache = prunedCache ?? state.initModelCache;
          if (prunedCache) cacheToSave = prunedCache;
          const nextTabs = configChanged ? clearClaudeTabInit(state.tabs, true) : null;
          const nextLastInit = configChanged ? null : state.lastInit;
          const synced = syncUntouchedTabsForProvider(
            { ...state, tabs: nextTabs ?? state.tabs, initModelCache },
            provider,
            nextLastInit,
            configChanged,
          );
          return {
            provider,
            ...(prunedCache ? { initModelCache } : {}),
            ...(configChanged ? { lastInit: null } : {}),
            ...(nextTabs ? { tabs: nextTabs } : {}),
            ...synced,
          };
        });
        if (cacheToSave) saveInitModelCache(cacheToSave);
      } catch {
        set({ provider: null });
      }
    },

    openProvider: (view) => {
      set({ providerOpen: true, providerView: view ?? null });
      void get().refreshProvider();
    },

    closeProvider: () => set({ providerOpen: false, providerView: null }),

    saveProfile: async (input) => {
      const provider = await bridge.providerSaveProfile(input);
      set({ provider });
      return provider;
    },

    deleteProfile: async (id) => {
      const provider = await bridge.providerDeleteProfile(id);
      set({ provider });
      return provider;
    },

    applyProvider: async (id) => {
      const stopped = await stopLiveTabs();
      const result = await bridge.providerApply(id);
      for (const tabId of stopped) {
        notice(tabId, msg("模型来源已切换，下一条消息以新配置续接"), "info");
      }
      let cacheToSave: Record<string, CachedModelInit> | null = null;
      set((state) => {
        const nextSourceKey = claudeModelCacheKey(result.state, state.guardEnabled);
        const nextFingerprint = providerConfigFingerprint(result.state);
        const prunedCache = pruneInitModelCacheEntry(state.initModelCache, nextSourceKey, nextFingerprint);
        const initModelCache = prunedCache ?? state.initModelCache;
        if (prunedCache) cacheToSave = prunedCache;
        const nextTabs = clearClaudeTabInit(state.tabs, false);
        const synced = syncUntouchedTabsForProvider(
          { ...state, tabs: nextTabs ?? state.tabs, initModelCache },
          result.state,
          null,
          true,
        );
        return {
          provider: result.state,
          authLoggedIn: null,
          authMethod: null,
          lastInit: null,
          ...(prunedCache ? { initModelCache } : {}),
          ...(nextTabs ? { tabs: nextTabs } : {}),
          ...synced,
        };
      });
      if (cacheToSave) saveInitModelCache(cacheToSave);
      return result;
    },

    restoreProvider: async () => {
      const stopped = await stopLiveTabs();
      const result = await bridge.providerRestore();
      for (const tabId of stopped) {
        notice(tabId, msg("模型来源已切换，下一条消息以新配置续接"), "info");
      }
      let cacheToSave: Record<string, CachedModelInit> | null = null;
      set((state) => {
        const nextSourceKey = claudeModelCacheKey(result.state, state.guardEnabled);
        const nextFingerprint = providerConfigFingerprint(result.state);
        const prunedCache = pruneInitModelCacheEntry(state.initModelCache, nextSourceKey, nextFingerprint);
        const initModelCache = prunedCache ?? state.initModelCache;
        if (prunedCache) cacheToSave = prunedCache;
        const nextTabs = clearClaudeTabInit(state.tabs, false);
        const synced = syncUntouchedTabsForProvider(
          { ...state, tabs: nextTabs ?? state.tabs, initModelCache },
          result.state,
          null,
          true,
        );
        return {
          provider: result.state,
          authLoggedIn: null,
          authMethod: null,
          lastInit: null,
          ...(prunedCache ? { initModelCache } : {}),
          ...(nextTabs ? { tabs: nextTabs } : {}),
          ...synced,
        };
      });
      if (cacheToSave) saveInitModelCache(cacheToSave);
      return result;
    },

    newChat: (cwd, initialDraft) => {
      if (routerPath(cwd)) return get().showToast(msg("Router 工作区仅供全局任务使用"), "warn");
      if (get().tasksOpen) blurActiveElementOnPageSwitch();
      set({tasksOpen:false, taskTarget:undefined, automationTarget:undefined, cloudTarget:undefined});
      freezeManualProjectOrder([cwd]);
      const state = get();
      const isReusable = (tab: TabState): boolean =>
        tab.cwd === cwd &&
        tab.harness === (state.settings.defaultHarness === "recent" ? recentHarness : state.settings.defaultHarness) &&
        !state.workspace.archivedIds.includes(tab.id) &&
        !tab.live &&
        !tab.chat.sessionId &&
        tab.chat.items.length === 0 &&
        !groupOf(tab) &&
        !tab.startingPrompt &&
        tab.chat.status !== "starting" &&
        tab.chat.status !== "running" &&
        tab.injectedPrompts.length === 0 &&
        !tab.draft.trim() &&
        tab.attachments.length === 0 &&
        tab.images.length === 0 &&
        !tab.composerHistory;

      const activeCandidate = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
      const existing = !initialDraft && (
        (activeCandidate && isReusable(activeCandidate) ? activeCandidate : undefined) ??
        Object.values(state.tabs)
          .filter(isReusable)
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]);

      if (existing) {
        const now = Date.now();
        if (state.workspace.sidebarSort === "manual" && state.workspace.manualOrder.includes(existing.id)) {
          updateWorkspace((w) => ({
            ...w,
            manualOrder: w.manualOrder.filter((k) => k !== existing.id),
          }));
        }
        set((prev) => ({
          activeTabId: existing.id,
          recentProjects: rememberProject(prev.recentProjects, cwd),
          ...withTab(prev, existing.id, (t) => {
            const acpConfig = { ...t.acpConfig };
            if (t.harness === "antigravity") {
              const mode = prev.acpDefaults.antigravity?.mode;
              if (mode) acpConfig.mode = mode;
              else delete acpConfig.mode;
            }
            return { ...t, acpConfig, lastActiveAt: now, updatedAt: now, unread: false };
          }),
          ...(prev.rightPanels[existing.id]?.fullscreen === true
            ? withPanels(prev, existing.id, (sidePanel, rightPanel) => ({
                sidePanel,
                rightPanel: { ...rightPanel, fullscreenMainActive: true },
              }))
            : {}),
        }));
        void get().refreshExtensions(cwd);
        if (!isAcp(existing.harness) && get().authLoggedIn === null && canLaunchClaude(get())) void get().checkAuth(cwd);
        return;
      }

      const id = newTabId();
      const defaults = defaultNewChatModelAndEffort(state);
      const tab = makeTab({ id, cwd }, state.settings, defaults);
      if (initialDraft) {
        tab.draft = initialDraft;
        tab.segments = textToSegments(initialDraft);
        tab.composerFocusSeq = 1;
      }
      set((prev) => ({
        tabs: { ...prev.tabs, [id]: tab },
        activeTabId: id,
        recentProjects: rememberProject(prev.recentProjects, cwd),
      }));
      void get().refreshExtensions(cwd);
      if (!isAcp(tab.harness) && get().authLoggedIn === null && canLaunchClaude(get())) void get().checkAuth(cwd);
    },

    openWorktreeDialog: (cwd) => set({ worktreeDialog: { cwd } }),
    closeWorktreeDialog: () => set({ worktreeDialog: null }),
    openWorktreeRemoveDialog: (space) => set({ worktreeRemoveTarget: space }),
    closeWorktreeRemoveDialog: () => set({ worktreeRemoveTarget: null }),

    createWorktreeSpace: async (args, unifiedBaseRef) => {
      const result = await bridge.worktreeCreate(args);
      const space: WorktreeSpace = {
        path: result.path,
        parentCwd: args.cwd,
        name: result.name,
        branch: result.branch,
        repos: result.repos.map((r) => ({ relPath: r.relPath, baseRef: r.baseRef })),
        createdAtMs: Date.now(),
      };
      updateWorkspace((w) => ({
        ...w,
        worktreeSpaces: [...w.worktreeSpaces.filter((s) => s.path !== space.path), space],
        worktreeDefaults: {
          ...w.worktreeDefaults,
          [args.cwd]: {
            baseRef: unifiedBaseRef,
            repos: args.repos.map((r) => r.relPath),
          },
        },
      }));
      set({ worktreeDialog: null });
      get().newChat(result.path);
      if (result.warnings.length > 0) {
        get().showToast(result.warnings[0], "warn");
      } else {
        get().showToast(msg("已创建 Worktree 空间 {name}", { name: result.name }), "info");
      }
      return result;
    },

    removeWorktreeSpace: async (space, opts) => {
      const state = get();
      const spaceTabIds = Object.values(state.tabs)
        .filter((tab) => tab.cwd === space.path)
        .map((tab) => tab.id);
      if (spaceTabIds.length > 0 && !confirmAndDiscardTabFileDrafts(spaceTabIds)) return;
      for (const tab of Object.values(state.tabs)) {
        if (tab.cwd !== space.path) continue;
        const hasLiveSide = state.sideChats[tab.id]?.threads.some((t) => t.live) ?? false;
        if (tab.live || hasLiveSide || isAcp(tab.harness)) {
          if (!await get().stopProcess(tab.id) && isAcp(tab.harness)) {
            get().showToast(msg("会话仍在退出，请稍后再删"), "error");
            return;
          }
        }
      }
      const result = await bridge.worktreeRemove({
        cwd: space.parentCwd,
        name: space.name,
        branch: space.branch,
        repos: space.repos.map((r) => r.relPath),
        deleteBranch: opts.deleteBranch,
        force: opts.force,
      });
      for (const tab of Object.values(state.tabs)) {
        if (tab.cwd !== space.path || !isAcp(tab.harness)) continue;
        for (const thread of get().sideChats[tab.id]?.threads ?? []) {
          if (thread.acpSessionId) await closeSideProcess(tab.id, thread, tab.harness);
        }
      }
      const archivedSessionIds = state.sessions
        .filter((s) => s.cwd === space.path)
        .map((s) => s.id);
      for (const tab of Object.values(state.tabs)) {
        if (tab.cwd === space.path) disposeCommitGen(tab.id);
      }
      set((s) => {
        const nextTabs = { ...s.tabs };
        const nextSideChats = { ...s.sideChats };
        const nextRightPanels = { ...s.rightPanels };
        const droppedTabIds = new Set<string>();
        for (const [id, tab] of Object.entries(nextTabs)) {
          if (tab.cwd === space.path) {
            mainComposerUndoRegistry.delete(id);
            sideChatUndoRegistry.deleteByPrefix(`${id}::`);
            delete nextTabs[id];
            delete nextSideChats[id];
            delete nextRightPanels[id];
            droppedTabIds.add(id);
          }
        }
        let nextActiveTabId = s.activeTabId;
        if (nextActiveTabId && droppedTabIds.has(nextActiveTabId)) {
          const archivedSet = new Set([...s.workspace.archivedIds, ...archivedSessionIds]);
          const candidates = Object.values(nextTabs)
            .filter((t) => !archivedSet.has(t.id) && !(t.chat.sessionId && archivedSet.has(t.chat.sessionId)))
            .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
          nextActiveTabId = candidates[0]?.id ?? null;
        }
        const nextWorkspace: WorkspaceMeta = {
          ...s.workspace,
          worktreeSpaces: s.workspace.worktreeSpaces.filter((sp) => sp.path !== space.path),
          archivedIds: [...new Set([...s.workspace.archivedIds, ...archivedSessionIds])],
        };
        saveWorkspaceMeta(nextWorkspace);
        return {
          tabs: nextTabs,
          sideChats: nextSideChats,
          rightPanels: nextRightPanels,
          activeTabId: nextActiveTabId,
          workspace: nextWorkspace,
          worktreeRemoveTarget: null,
        };
      });
      if (result.warnings.length > 0) {
        get().showToast(result.warnings[0], "warn");
      } else {
        get().showToast(msg("已移除 Worktree 空间 {name}", { name: space.name }), "info");
      }
    },

    setTabCwd: (tabId, cwd) => {
      const clean = cwd.trim();
      if (!clean) return;
      if (routerPath(clean)) return get().showToast(msg("Router 工作区仅供全局任务使用"), "warn");
      const state = get();
      const tab = state.tabs[tabId];
      if (!tab || tab.cwd === clean) return;
      if (!isBlankNewChatTab(tab, Boolean(state.sideChats[tabId]?.threads.length))) return;
      freezeManualProjectOrder([clean]);
      set((prev) => {
        const current = prev.tabs[tabId];
        if (!current || current.cwd === clean) return {};
        if (!isBlankNewChatTab(current, Boolean(prev.sideChats[tabId]?.threads.length))) return {};
        const nextRightPanels =
          tabId in prev.rightPanels
            ? Object.fromEntries(Object.entries(prev.rightPanels).filter(([k]) => k !== tabId))
            : prev.rightPanels;
        const followFilter =
          prev.workspace.sidebarView === "cards" &&
          prev.workspace.sidebarTab === "active" &&
          prev.sidebarProject !== null;
        return {
          ...withTab(prev, tabId, (t) => ({
            ...t,
            cwd: clean,
            projectName: projectNameOf(clean),
            chat: { ...t.chat, cwd: clean },
          })),
          rightPanels: nextRightPanels,
          recentProjects: rememberProject(prev.recentProjects, clean),
          ...(followFilter
            ? { sidebarProject: resolveTopLevelProjectCwd(clean, prev.workspace.worktreeSpaces) }
            : {}),
        };
      });
      void get().refreshExtensions(clean);
      const updated = get().tabs[tabId];
      if (updated && !isAcp(updated.harness) && get().authLoggedIn === null && canLaunchClaude(get())) {
        void get().checkAuth(clean);
      }
    },

    setWelcomeCwd: (cwd) => {
      const clean = cwd.trim();
      set((state) => ({
        welcomeTab: {
          ...state.welcomeTab,
          cwd: clean,
          projectName: projectNameOf(clean),
          chat: { ...state.welcomeTab.chat, cwd: clean },
        },
      }));
      if (clean && !tabHasDraftContent(get().welcomeTab)) {
        hydrateTabDraftIfEmpty(WELCOME_TAB_ID, draftWelcomeKey(clean));
      }
      void get().refreshExtensions(clean || null);
    },

    openSessionSearchResult: async ({ entry, ...search }) => {
      // Publish the navigation request with the selected tab. MessageList waits
      // for replay, so late I/O can never select the session again.
      const existing = entry.tabId ? get().tabs[entry.tabId] : undefined;
      let loading: Promise<void> | undefined;
      if (existing) get().selectTab(existing.id);
      else if (entry.summary) loading = get().openSession(entry.summary);
      else return get().showToast(msg("未找到对应的来源会话"), "warn");

      const state = get();
      const tab = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
      if (!tab || tab.harness !== entry.harness || (entry.cwd && tab.cwd !== entry.cwd) ||
          (entry.sessionId ? tab.chat.sessionId !== entry.sessionId : tab.id !== entry.tabId)) return;
      const seq = ++chatScrollSeq;
      const panel = state.rightPanels[tab.id];
      set({
        chatScrollRequest: { tabId: tab.id, search, seq, highlight: true },
        ...(panel?.open && panel.fullscreen ? {
          rightPanels: { ...state.rightPanels, [tab.id]: { ...panel, fullscreenMainActive: true } },
        } : {}),
      });
      await (loading ?? loadingHistory.get(tab.id));
      if (get().tabs[tab.id]?.task?.restored) get().clearChatScrollRequest(seq);
    },

    openSession: async (summary, initialAcpConfig) => {
      if (routerPath(summary.cwd)) return get().showToast(msg("请从全局任务进入 Router"), "warn");
      const { cwd, title, harness = "claude" } = summary;
      const updatedAt = summary.modifiedAtMs ?? 0;
      const state = get();
      const existing = Object.values(state.tabs).find(tab =>
        tab.chat.sessionId === summary.id && tab.harness === harness &&
        (!cwd || !tab.cwd || tab.cwd === cwd));
      if (existing) {
        const sKey = draftSessionKey(harness, summary.id);
        hydrateTabDraftIfEmpty(existing.id, sKey);
        if (!state.rightPanels[existing.id]) {
          restoreSessionWorkbenchAndSideDrafts(existing.id, sKey, harness, existing.cwd);
        }
        get().selectTab(existing.id);
        return;
      }
      set({ tasksOpen: false });
      freezeManualProjectOrder([cwd]);
      const id = newTabId();
      const acp = isAcp(harness);
      const tab = makeTab({
        id, cwd, title, harness, updatedAt, restoring: true,
        ...(acp ? { acpConfig: initialAcpConfig ? { ...initialAcpConfig }
          : resumedAcpConfig(state.acpDefaults, harness) }
          : { task: { restored: true } }),
        chat: createChatState({ cwd, sessionId: summary.id, harness }),
      }, state.settings, acp ? undefined : defaultNewChatModelAndEffort(state));

      // Publish the tab before I/O. A second click reuses it, and a late
      // history response can only update its own tab, never the selection.
      set(s => ({
        tabs: { ...s.tabs, [id]: tab },
        activeTabId: id,
        recentProjects: cwd && !s.workspace.archivedIds.includes(summary.id)
          ? rememberProject(s.recentProjects, cwd) : s.recentProjects,
      }));
      const sKey = draftSessionKey(harness, summary.id);
      hydrateTabDraftIfEmpty(id, sKey);
      restoreSessionWorkbenchAndSideDrafts(id, sKey, harness, cwd);
      if (acp) {
        const started = await startLiveProcess(id);
        if (!started) {
          set((s) => withTab(s, id, (t) => (t.restoring ? { ...t, restoring: false } : t)));
        }
        return;
      }
      const loading = restoreHistory(id, summary);
      if (get().authLoggedIn === null && canLaunchClaude(get())) void get().checkAuth(cwd);
      if (cwd) void get().refreshExtensions(cwd);
      await loading;
    },

    selectTab: (tabId) => {
      const target = get().tabs[tabId];
      if (!target) return;
      if (target.task?.restored) {
        // A late read failure must not bring back a reminder that was ignored or archived.
        void restoreHistory(tabId).then((ok) => {
          const current = get().tabs[tabId];
          if (ok && current?.unread && current.task?.completed === target.task?.completed) get().markTaskRead(tabId);
        });
      }
      freezeManualProjectOrder([target.cwd]);
      set((state) => {
        const isAlreadyActive = !state.tasksOpen && state.activeTabId === tabId;
        const isFullscreen =
          state.rightPanels[tabId]?.open === true && state.rightPanels[tabId]?.fullscreen === true;
        return {
          tasksOpen:false,
          activeTabId: tabId,
          ...withTab(state, tabId, (tab) => ({ ...tab, lastActiveAt: Date.now(), unread: tab.task?.restored ? tab.unread : false })),
          ...(isAlreadyActive && isFullscreen
            ? withPanels(state, tabId, (sidePanel, rightPanel) => ({
                sidePanel,
                rightPanel: { ...rightPanel, fullscreenMainActive: true },
              }))
            : {}),
        };
      });
      if (target) void get().refreshExtensions(target.cwd);
    },

    setDraft: (text) => {
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => ({
          ...tab,
          draft: text,
          segments: textToSegments(text),
          composerHistory: null,
        })),
      );
    },

    setDraftSegments: (segments, targetTabId) => {
      const updater = (tab: TabState): TabState => ({
        ...tab,
        segments,
        draft: segmentsToPlainText(segments),
        composerHistory: null,
      });
      set((state) => {
        if (!targetTabId) {
          return withActiveOrWelcomeTab(state, updater);
        }
        if (state.welcomeTab.id === targetTabId) {
          return { welcomeTab: updater(state.welcomeTab) };
        }
        if (state.tabs[targetTabId]) {
          return withTab(state, targetTabId, updater);
        }
        return state;
      });
    },

    recoverUnsent: (tabId, noticeId) => {
      set(state => withTab(state, tabId, t => {
        const item = t.chat.items.find(i => i.id === noticeId);
        if (item?.kind !== "notice" || !item.unsent) return t;
        const draft = item.unsent;
        const history = preserveDisplacedDraftOnRecall(collectPromptHistory(t.chat.items), t.composerHistory, t, draft);
        mainComposerUndoRegistry.onHistoryStep(tabId, {
          segments: draft.segments, attachments: draft.attachments, caret: { kind: "end" },
        }, history !== null, Boolean(t.composerHistory));
        return {
          ...t, ...draft, composerHistory: history, composerFocusSeq: (t.composerFocusSeq ?? 0) + 1,
        };
      }));
    },

    applyComposerHistory: (tabId, draft, history) => {
      set((state) => {
        const patch = (tab: TabState): TabState => ({
          ...tab,
          draft: draft.draft,
          segments: draft.segments,
          attachments: draft.attachments,
          images: draft.images,
          composerHistory: history,
        });
        if (state.tabs[tabId]) {
          return { tabs: { ...state.tabs, [tabId]: patch(state.tabs[tabId]) } };
        }
        if (state.welcomeTab.id === tabId) {
          return { welcomeTab: patch(state.welcomeTab) };
        }
        return {};
      });
    },

    applyComposerUndoSnapshot: (tabId, segments, attachments) => {
      set((state) => {
        const patch = (tab: TabState): TabState => {
          const merged = mergeHydratedAttachments(attachments, [
            tab.attachments,
            tab.composerHistory?.savedDraft.attachments ?? [],
            tab.composerHistory?.recalledDraft?.attachments ?? [],
          ]);
          const syncedSegments = syncMentionLabels(segments, merged.attachments);
          return {
            ...tab,
            segments: syncedSegments,
            draft: segmentsToPlainText(syncedSegments),
            attachments: merged.attachments,
            images: merged.images,
            composerHistory: null,
          };
        };
        if (state.tabs[tabId]) {
          return { tabs: { ...state.tabs, [tabId]: patch(state.tabs[tabId]) } };
        }
        if (state.welcomeTab.id === tabId) {
          return { welcomeTab: patch(state.welcomeTab) };
        }
        return {};
      });
    },

    addImages: (images) => {
      if (images.length === 0) return;
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => {
          const incoming: AttachmentItem[] = images.map((img, idx) => ({
            id: img.id,
            kind: "image",
            index: idx + 1,
            name: msg("图片 {value}", { value: idx + 1 }),
            mediaType: img.mediaType,
            data: img.data,
          }));
          const attachments = normalizeAttachments(tab.attachments, incoming);
          return {
            ...tab,
            attachments,
            images: attachmentsToUserImages(attachments),
            composerHistory: null,
          };
        }),
      );
    },

    removeImage: (imageId) => {
      get().removeAttachment(imageId);
    },

    addAttachments: (items) => {
      if (items.length === 0) return;
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => {
          const attachments = normalizeAttachments(tab.attachments, items);
          return {
            ...tab,
            attachments,
            images: attachmentsToUserImages(attachments),
            composerHistory: null,
          };
        }),
      );
    },

    addFilePaths: async (paths) => {
      if (paths.length === 0) return [];
      const built: AttachmentItem[] = [];
      for (const path of paths) {
        let meta: FileMeta;
        try {
          meta = await bridge.inspectFile(path);
        } catch {
          meta = fallbackFileMeta(path);
        }
        let mediaType = meta.mediaType ?? undefined;
        let data: string | undefined;
        let previewUrl: string | undefined;
        let size = meta.size;
        if (meta.isImage) {
          try {
            const img = await bridge.readImageFile(path);
            mediaType = img.mediaType;
            data = img.data;
          } catch {
            // keep path-based image attachment when local bytes cannot be read (e.g. browser preview)
          }
        } else if (meta.fileKind === "video" && bridge.registerMediaFile) {
          try {
            const media = await bridge.registerMediaFile(path);
            previewUrl = media.url;
            mediaType = media.mediaType;
            if (!size && media.size > 0) size = media.size;
          } catch {
            // keep path-based video attachment when local media cannot be registered
          }
        }
        built.push({
          id: makeAttachmentId(),
          kind: meta.fileKind,
          index: 1,
          name: meta.name,
          path: meta.path,
          size,
          mediaType,
          data,
          ...(previewUrl ? { previewUrl } : {}),
        });
      }
      get().addAttachments(built);
      const state = get();
      const targetTab = state.activeTabId ? state.tabs[state.activeTabId] : state.welcomeTab;
      const byId = new Map((targetTab?.attachments ?? []).map((item) => [item.id, item]));
      return built.map((item) => byId.get(item.id) ?? item);
    },

    hydrateAttachment: async (tabId, attachmentId, path) => {
      const findTab = (state: AppState): TabState | null =>
        state.tabs[tabId] ?? (state.welcomeTab.id === tabId ? state.welcomeTab : null);

      const initialTab = findTab(get());
      const initialItem =
        initialTab?.attachments.find((item) => item.id === attachmentId) ??
        initialTab?.composerHistory?.savedDraft.attachments.find((item) => item.id === attachmentId) ??
        initialTab?.composerHistory?.recalledDraft?.attachments.find((item) => item.id === attachmentId);
      if (!initialTab || !initialItem) return;

      let meta: FileMeta | null = null;
      try {
        meta = await bridge.inspectFile(path);
      } catch {
        // keep basic metadata if file cannot be inspected
      }

      let mediaType = meta?.mediaType ?? initialItem.mediaType;
      let data = initialItem.data;
      let previewUrl = initialItem.previewUrl;
      const shouldReadImage =
        (meta ? meta.isImage : initialItem.kind === "image") &&
        !data &&
        !rejectsImages(findTab(get()) ?? initialTab);
      const shouldRegisterVideo =
        (meta ? meta.fileKind === "video" : initialItem.kind === "video") &&
        !previewUrl &&
        Boolean(bridge.registerMediaFile);

      if (shouldReadImage) {
        try {
          const img = await bridge.readImageFile(path);
          mediaType = img.mediaType;
          data = img.data;
        } catch {
          // keep path-based attachment when image bytes cannot be read
        }
      } else if (shouldRegisterVideo && bridge.registerMediaFile) {
        try {
          const media = await bridge.registerMediaFile(path);
          previewUrl = media.url;
          mediaType = media.mediaType;
        } catch {
          // keep path-based attachment when video cannot be registered
        }
      }

      set((state) => {
        const hydrateList = (list: AttachmentItem[], allowImageBytes: boolean): AttachmentItem[] | null => {
          const idx = list.findIndex((item) => item.id === attachmentId);
          if (idx === -1) return null;
          const prev = list[idx];
          const isVideo = (meta?.fileKind ?? prev.kind) === "video";
          const nextItem: AttachmentItem = {
            ...prev,
            ...(meta?.size !== undefined ? { size: meta.size } : {}),
            ...((allowImageBytes || isVideo) && mediaType ? { mediaType } : {}),
            ...(allowImageBytes && data ? { data } : {}),
            ...(isVideo && previewUrl ? { previewUrl } : {}),
          };
          const attachments = list.slice();
          attachments[idx] = nextItem;
          return attachments;
        };

        const patchTab = (tab: TabState): TabState => {
          const allowImageBytes = !rejectsImages(tab);
          const nextActive = hydrateList(tab.attachments, allowImageBytes);
          if (nextActive) {
            return {
              ...tab,
              attachments: nextActive,
              images: attachmentsToUserImages(nextActive),
            };
          }
          const history = tab.composerHistory;
          if (!history) return tab;
          const nextSaved = hydrateList(history.savedDraft.attachments, allowImageBytes);
          const nextRecalled = history.recalledDraft
            ? hydrateList(history.recalledDraft.attachments, allowImageBytes)
            : null;
          if (!nextSaved && !nextRecalled) return tab;
          return {
            ...tab,
            composerHistory: {
              ...history,
              savedDraft: nextSaved
                ? {
                    ...history.savedDraft,
                    attachments: nextSaved,
                    images: attachmentsToUserImages(nextSaved),
                  }
                : history.savedDraft,
              ...(history.recalledDraft
                ? {
                    recalledDraft: nextRecalled
                      ? {
                          ...history.recalledDraft,
                          attachments: nextRecalled,
                          images: attachmentsToUserImages(nextRecalled),
                        }
                      : history.recalledDraft,
                  }
                : {}),
            },
          };
        };

        if (state.tabs[tabId]) {
          const current = state.tabs[tabId];
          const next = patchTab(current);
          return next === current ? {} : { tabs: { ...state.tabs, [tabId]: next } };
        }
        if (state.welcomeTab.id === tabId) {
          const next = patchTab(state.welcomeTab);
          return next === state.welcomeTab ? {} : { welcomeTab: next };
        }
        return {};
      });
    },

    removeAttachment: (attachmentId) => {
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => {
          const { attachments, segments } = removeAttachmentWithReindex(
            tab.attachments,
            tab.segments,
            attachmentId,
          );
          return {
            ...tab,
            attachments,
            images: attachmentsToUserImages(attachments),
            segments,
            draft: segmentsToPlainText(segments),
            composerHistory: null,
          };
        }),
      );
    },

    enqueuePrompt: (text, tabId, images, attachments) => {
      const targetId = tabId ?? get().activeTabId;
      const trimmed = text.trim();
      const normalizedAttachments =
        attachments !== undefined ? normalizeAttachments([], attachments) : undefined;
      const imgs = normalizedAttachments ? attachmentsToUserImages(normalizedAttachments) : (images ?? []);
      const hasAttachments = Boolean(normalizedAttachments?.length);
      if (!targetId || (!trimmed && imgs.length === 0 && !hasAttachments)) return;
      const current = get().tabs[targetId];
      if (!current) return;
      if (rejectsImages(current) && imgs.length > 0) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      if (
        !hasCapability(current.harness, "chat.files") &&
        normalizedAttachments?.some((att) => att.kind !== "image")
      ) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
        return;
      }
      set((state) =>
        withTab(state, targetId, (tab) => {
          const nextQueue = appendQueuedPrompt(tab.queuedPrompts, trimmed, imgs.length > 0 || hasAttachments);
          if (nextQueue === tab.queuedPrompts) return tab;
          const nextQueuedImages =
            imgs.length > 0 || tab.task?.queuedImages
              ? [...(tab.task?.queuedImages ?? tab.queuedPrompts.map(() => [])), imgs]
              : undefined;
          const nextQueuedAttachments =
            hasAttachments || tab.task?.queuedAttachments
              ? [
                  ...(tab.task?.queuedAttachments ??
                    tab.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(tab.task, i))),
                  normalizedAttachments ?? imagesToAttachments(imgs),
                ]
              : undefined;
          return {
            ...tab,
            queuedPrompts: nextQueue,
            ...(nextQueuedImages || nextQueuedAttachments
              ? {
                  task: {
                    ...tab.task,
                    ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                    ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                  },
                }
              : {}),
          };
        }, state.tabs[targetId]?.queuedPrompts.length),
      );
    },

    updateQueuedPrompt: (index, text, tabId, images, attachments, expectedQueueId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      const current = get().tabs[targetId];
      if (!current) return;
      const targetIndex = resolveQueuedItemIndex(
        current.queuedPrompts.length,
        current.task?.queuedIds,
        index,
        expectedQueueId,
      );
      if (targetIndex < 0) return;
      const existingAttachments = resolveQueuedItemAttachments(current.task, targetIndex);
      const nextAttachments =
        attachments !== undefined
          ? normalizeAttachments([], attachments)
          : images !== undefined
            ? normalizeAttachments(
                existingAttachments.filter((att) => att.kind !== "image"),
                imagesToAttachments(images),
              )
            : existingAttachments;
      const nextImages =
        attachments !== undefined
          ? attachmentsToUserImages(nextAttachments)
          : images !== undefined
            ? images
            : (current.task?.queuedImages?.[targetIndex] ?? attachmentsToUserImages(nextAttachments));
      const allowEmpty = nextImages.length > 0 || nextAttachments.length > 0;
      const op = current.task?.routerQueue?.[targetIndex];
      const keep = Boolean(text.trim() || allowEmpty);
      const jobSummary =
        text.trim() ||
        formatQueuedAttachmentSummary(
          nextAttachments.length > 0 ? nextAttachments : imagesToAttachments(nextImages),
        );
      updateJob(op, keep ? { message: jobSummary, imageCount: nextImages.length || undefined } : { status: "cancelled", endedAt: Date.now() });
      set((state) =>
        withTab(state, targetId, (tab) => {
          const resolvedIndex = resolveQueuedItemIndex(
            tab.queuedPrompts.length,
            tab.task?.queuedIds,
            targetIndex,
            expectedQueueId,
          );
          if (resolvedIndex < 0) return tab;
          const nextQueue = editQueuedPrompt(tab.queuedPrompts, resolvedIndex, text, allowEmpty);
          if (nextQueue.length < tab.queuedPrompts.length || (images === undefined && attachments === undefined)) {
            return { ...tab, queuedPrompts: nextQueue };
          }
          const shouldTrackImages = nextImages.length > 0 || Boolean(tab.task?.queuedImages);
          const nextQueuedImages = shouldTrackImages
            ? (tab.task?.queuedImages ?? tab.queuedPrompts.map(() => [])).slice()
            : undefined;
          if (nextQueuedImages) nextQueuedImages[resolvedIndex] = nextImages;

          const shouldTrackAttachments =
            attachments !== undefined
              ? nextAttachments.length > 0 || Boolean(tab.task?.queuedAttachments)
              : Boolean(tab.task?.queuedAttachments);
          const nextQueuedAttachments = shouldTrackAttachments
            ? (
                tab.task?.queuedAttachments ??
                tab.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(tab.task, i))
              ).slice()
            : undefined;
          if (nextQueuedAttachments) nextQueuedAttachments[resolvedIndex] = nextAttachments;

          return {
            ...tab,
            queuedPrompts: nextQueue,
            ...(nextQueuedImages || nextQueuedAttachments
              ? {
                  task: {
                    ...tab.task,
                    ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                    ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                  },
                }
              : {}),
          };
        }, targetIndex),
      );
    },

    removeQueuedPrompt: (index, tabId, expectedQueueId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      const current = get().tabs[targetId];
      if (!current) return;
      const targetIndex = resolveQueuedItemIndex(
        current.queuedPrompts.length,
        current.task?.queuedIds,
        index,
        expectedQueueId,
      );
      if (targetIndex < 0) return;
      set((state) =>
        withTab(state, targetId, (tab) => {
          const resolved = resolveQueuedItemIndex(
            tab.queuedPrompts.length,
            tab.task?.queuedIds,
            targetIndex,
            expectedQueueId,
          );
          if (resolved < 0) return tab;
          return {
            ...tab,
            ...(resolved === 0 && tab.queueHold === "uncertain" ? { queueHold: undefined } : {}),
            queuedPrompts: removeQueuedPromptAt(tab.queuedPrompts, resolved),
          };
        }, targetIndex),
      );
      offerQueueUndo(current, targetIndex);
    },

    clearQueuedPrompts: (tabId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      const current = get().tabs[targetId];
      if (!current) return;
      set((state) =>
        withTab(state, targetId, (tab) => ({
          ...tab,
          queuedPrompts: [],
        })),
      );
      offerQueueUndo(current);
    },

    steerPrompt: async (text, tabId, images, attachments) => {
      flushEvents();
      const targetId = tabId ?? get().activeTabId;
      const trimmed = text.trim();
      if (!targetId) return;
      const tab = get().tabs[targetId];
      if (!tab) return;
      const serialized = serializeQueuedPrompt(trimmed, attachments, images, tab.cwd);
      const imgs = serialized.localImages;
      const resolvedAttachments = serialized.attachments;
      if (!serialized.text && serialized.images.length === 0) return;
      if (!canLaunchTab(get(), tab)) return;
      if (rejectsImages(tab) && serialized.images.length > 0) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      if (
        !hasCapability(tab.harness, "chat.files") &&
        resolvedAttachments.some((att) => att.kind !== "image")
      ) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
        return;
      }
      freezeManualProjectOrder([tab.cwd]);

      const isBusy =
        tab.chat.status === "running" ||
        tab.chat.status === "starting" ||
        tab.chat.pending.length > 0 ||
        tab.injectedPrompts.length > 0;
      if (!isBusy) {
        await sendQueuedPrompt(targetId, trimmed, true, undefined, imgs, resolvedAttachments);
        return;
      }

      const requeue = (uncertain = false) => {
        set((state) =>
          withTab(state, targetId, (t) => {
            const nextQueuedImages =
              imgs.length > 0 || t.task?.queuedImages
                ? [imgs, ...(t.task?.queuedImages ?? t.queuedPrompts.map(() => []))]
                : undefined;
            const nextQueuedAttachments =
              resolvedAttachments.length > 0 || t.task?.queuedAttachments
                ? [
                    resolvedAttachments,
                    ...(t.task?.queuedAttachments ??
                      t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
                  ]
                : undefined;
            return {
              ...t,
              queueHold: uncertain ? "uncertain" : t.queueHold,
              queuedPrompts: [trimmed, ...t.queuedPrompts],
              ...(nextQueuedImages || nextQueuedAttachments
                ? {
                    task: {
                      ...t.task,
                      ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                      ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                    },
                  }
                : {}),
            };
          }, 0),
        );
      };
      if (!tab.live) {
        requeue();
        return;
      }
      if (isAcp(tab.harness)) {
        if (!hasCapability(tab.harness, "chat.steer") || tab.chat.status !== "running" || tab.chat.pending.length > 0 || tab.chat.interruptRequested ||
            /^\/(?:btw|usage|rewind|fork)(?:\s|$)/.test(trimmed)) {
          requeue();
          get().showToast(msg("当前无法插入，消息仍在队列中"), "info");
          return;
        }

        const now = Date.now();
        const seq = tab.chat.seq + 1;
        const id = `i${seq}`;
        const message: Item = {
          kind: "user",
          id,
          text: serialized.displayText,
          images: imgs,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          timestamp: now,
          inlineReply: true,
        };
        set((state) => withTab(state, targetId, (t) => ({
          ...t,
          chat: { ...t.chat, seq, items: [...t.chat.items, message] },
        })));
        try {
          await bridge.acpSteer(targetId, serialized.text, serialized.images);
        } catch (error) {
          set((state) => withTab(state, targetId, (t) => ({
            ...t,
            chat: { ...t.chat, items: t.chat.items.filter((item) => item !== message) },
          })));
          requeue(uncertainDelivery(error));
          get().showToast(msg("无法插入消息，已放回队列：{error}", { error: errorText(error) }), "warn");
        }
        return;
      }

      const injectionId = nextQueuedPromptId();
      set((state) =>
        withTab(state, targetId, (t) => ({
          ...t,
          injectedPrompts: [...t.injectedPrompts, trimmed],
          injectedIds: [...ensureAlignedQueueIds(t.injectedPrompts, t.injectedIds), injectionId],
          ...(imgs.length > 0 || t.injectedImages
            ? { injectedImages: [...(t.injectedImages ?? t.injectedPrompts.map(() => [])), imgs] }
            : {}),
          ...(resolvedAttachments.length > 0 || t.injectedAttachments
            ? {
                injectedAttachments: [
                  ...(t.injectedAttachments ??
                    t.injectedPrompts.map((_, i) => imagesToAttachments(t.injectedImages?.[i] ?? []))),
                  resolvedAttachments,
                ],
              }
            : {}),
        })),
      );
      try {
        await bridge.sendUserMessage(targetId, serialized.text, serialized.images);
        get().showToast(msg("已发送至 Claude，将在当前步骤完成后生效"), "info");
      } catch (error) {
        flushEvents();
        if (!get().tabs[targetId]?.injectedIds?.includes(injectionId)) return;
        set((state) =>
          withTab(state, targetId, (t) => {
            const remaining = withdrawInjection(t, injectionId);
            if (!remaining) return t;
            const nextQueuedImages =
              imgs.length > 0 || t.task?.queuedImages
                ? [imgs, ...(t.task?.queuedImages ?? t.queuedPrompts.map(() => []))]
                : undefined;
            const nextQueuedAttachments =
              resolvedAttachments.length > 0 || t.task?.queuedAttachments
                ? [
                    resolvedAttachments,
                    ...(t.task?.queuedAttachments ??
                      t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
                  ]
                : undefined;
            return {
              ...t,
              ...remaining,
              queueHold: uncertainDelivery(error) ? "uncertain" : t.queueHold,
              queuedPrompts: [trimmed, ...t.queuedPrompts],
              ...(nextQueuedImages || nextQueuedAttachments
                ? {
                    task: {
                      ...t.task,
                      ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                      ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                    },
                  }
                : {}),
            };
          }, 0),
        );
        get().showToast(msg("无法发送消息：{error}", { error: errorText(error) }), "error");
      }
    },

    sendQueuedNow: async (index, tabId, expectedQueueId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      let beforeFlush = get().tabs[targetId];
      if (!beforeFlush || !canLaunchTab(get(), beforeFlush)) return;
      if (beforeFlush.task?.restored) {
        if (!await restoreHistory(targetId)) return;
        beforeFlush = get().tabs[targetId];
        if (!beforeFlush || !canLaunchTab(get(), beforeFlush)) return;
      }
      const initialIndex = resolveQueuedItemIndex(
        beforeFlush.queuedPrompts.length,
        beforeFlush.task?.queuedIds,
        index,
        expectedQueueId,
      );
      if (initialIndex < 0) return;
      const targetQueueId =
        expectedQueueId ?? alignedQueueIds(beforeFlush.task?.queuedIds, beforeFlush.queuedPrompts.length)?.[initialIndex];
      const desiredPrompt = beforeFlush.queuedPrompts[initialIndex];
      const desiredImages = beforeFlush.task?.queuedImages?.[initialIndex] ?? [];
      const desiredAttachments = resolveQueuedItemAttachments(beforeFlush.task, initialIndex);
      if (
        desiredPrompt === undefined ||
        (!desiredPrompt && desiredImages.length === 0 && desiredAttachments.length === 0)
      ) {
        return;
      }

      flushEvents();

      const tab = get().tabs[targetId];
      if (!tab) return;
      const alignedIds = alignedQueueIds(tab.task?.queuedIds, tab.queuedPrompts.length);
      const currentIndex = targetQueueId
        ? (alignedIds ? alignedIds.indexOf(targetQueueId) : -1)
        : tab.queuedPrompts[initialIndex] === desiredPrompt
          ? initialIndex
          : tab.queuedPrompts.indexOf(desiredPrompt);
      if (currentIndex < 0 || isEditingQueuedItem(targetId, tab.task?.queuedIds, currentIndex)) return;

      const taken = takeQueuedPromptAt(tab.queuedPrompts, currentIndex);
      if (!taken) return;
      const images = tab.task?.queuedImages?.[currentIndex];
      const attachments = resolveQueuedItemAttachments(tab.task, currentIndex);
      if (missingQueueImage(attachments)) {
        return get().showToast(msg("无法读取队列图片，请重新添加后再发送"), "warn");
      }
      const hasImages = Boolean(
        images?.length || attachments.some((att) => att.kind === "image" && Boolean(att.mediaType && att.data)),
      );
      if (rejectsImages(tab) && hasImages) {
        return get().showToast(msg("此运行环境不支持图片，消息仍在队列中"), "warn");
      }
      if (!hasCapability(tab.harness, "chat.files") && attachments.some((att) => att.kind !== "image")) {
        return get().showToast(msg("此运行环境不支持文件引用，消息仍在队列中"), "warn");
      }
      const operation = tab.task?.routerQueue?.[currentIndex];
      if (operation && (["pending","running"].includes(groupOf(tab) ?? "") || tab.chat.status === "starting")) {
        return get().showToast(msg("Router 派发的消息将在独立轮次执行，请等待当前轮结束"), "info");
      }
      if (operation && !canReserve(get(),targetId)) return get().showToast(msg("运行名额已满，消息仍在队列中"),"info");
      set((state) =>
        withTab(state, targetId, (t) => ({
          ...t,
          queueHold: currentIndex === 0 ? undefined : t.queueHold,
          queuedPrompts: removeQueuedPromptAt(t.queuedPrompts, currentIndex),
        }), currentIndex),
      );
      if (operation) {
        await sendQueuedPrompt(targetId, taken.prompt, true, operation, images, attachments);
        return;
      }
      await get().steerPrompt(taken.prompt, targetId, images, attachments);
    },

    compactContext: async (tabId) => {
      flushEvents();
      const tab = get().tabs[tabId];
      if (!tab?.chat.sessionId || tab.chat.status !== "idle" || !supportsCompact(tab.harness, tab.chat.acp?.commands) ||
          recallInFlight.has(tabId) || tab.chat.pending.length || tab.injectedPrompts.length || !canLaunchTab(get(), tab)) {
        get().showToast(msg("当前会话暂时无法压缩上下文"), "warn");
        return;
      }
      // Keep the user's draft, attachments and queued prompts separate from this command.
      await sendQueuedPrompt(tabId, "/compact");
    },

    send: async () => {
      flushEvents();
      let state = get();
      let tabId = state.activeTabId;
      if (tabId && recallInFlight.has(tabId)) return;
      if (!tabId) {
        const welcome = state.welcomeTab;
        const isBtwWelcome =
          stripBtwPrefixFromSegments(
            welcome.segments.length > 0 ? welcome.segments : textToSegments(welcome.draft),
          ) !== null;
        const previewPayload = serializeDraftForSend(
          welcome.segments,
          welcome.attachments,
          welcome.cwd,
        );
        if (!isBtwWelcome && !previewPayload.text && previewPayload.images.length === 0) {
          return;
        }
        if (!isBtwWelcome && !canLaunchTab(state, welcome)) {
          return;
        }
        let targetCwd = welcome.cwd;
        if (!targetCwd) {
          const picked = await bridge.pickDirectory();
          if (!picked) {
            get().showToast(msg("请先选择一个项目文件夹"), "warn");
            return;
          }
          get().addProject(picked);
          get().setWelcomeCwd(picked);
          targetCwd = picked;
        }
        const promotedId = promoteWelcomeTab(targetCwd);
        if (!promotedId) return;
        mainComposerUndoRegistry.delete(state.welcomeTab.id);
        state = get();
        tabId = promotedId;
      }
      let tab = tabId ? state.tabs[tabId] : undefined;
      if (!tab || !tabId) return;
      if (modeSwitchInFlight.has(tabId) && tab.chat.status !== "starting") {
        get().showToast(msg("正在切换权限模式，消息已保留"), "info");
        return;
      }
      if (tab.task?.restored) {
        const loaded = await restoreHistory(tabId);
        state = get();
        const restored = state.tabs[tabId];
        if (!restored) return;
        if (!loaded) {
          if (!restored.lastError && restored.chat.status === "starting") {
            get().showToast(msg("会话未就绪，请重新发送"), "warn");
          }
          return;
        }
        // An explicit send belongs to its original conversation even if the
        // user switches tabs while it loads. Keep UI commands in the foreground.
        if (state.activeTabId !== tabId && tab.draft.trimStart().startsWith("/")) return;
        // Never send a replacement draft typed while the transcript was loading.
        const originalAttachments = tab.attachments;
        if (restored.draft !== tab.draft || !segmentsStructurallyEqual(restored.segments, tab.segments) ||
            restored.attachments.length !== originalAttachments.length ||
            restored.attachments.some((item, index) => item !== originalAttachments[index])) {
          if (tabHasDraftContent(restored)) get().showToast(msg("加载期间草稿有更新，请确认后重新发送"), "info");
          return;
        }
        tab = restored;
      }
      freezeManualProjectOrder([tab.cwd]);

      const trimmedDraft = tab.draft.trim();
      if (!hasCapability(tab.harness, "chat.files") && tab.attachments.some(a => a.kind !== "image")) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
        return;
      }
      if (trimmedDraft === "/compact" && isAcp(tab.harness)) {
        if (!tab.attachments.length && tab.chat.sessionId && supportsCompact(tab.harness, tab.chat.acp?.commands)
            && tab.chat.status === "idle" && !tab.chat.pending.length && !tab.injectedPrompts.length && canLaunchTab(get(), tab)) {
          mainComposerUndoRegistry.delete(tabId);
          set(s => withTab(s, tabId, t => ({ ...t, draft: "", segments: [], composerHistory: null })));
          await get().compactContext(tabId);
        } else get().showToast(msg("请在支持压缩的空闲会话中单独执行 /compact"), "warn");
        return;
      }
      if (/^\/usage$/i.test(trimmedDraft) && isAcp(tab.harness)) {
        if (!supportsUsage(tab.harness, tab.chat.acp?.commands)) {
          get().showToast(msg("请使用 Helm 界面操作此功能"), "warn");
          return;
        }
        if (tab.attachments.length || !tab.live || !tab.chat.sessionId || tab.chat.status !== "idle" ||
            tab.chat.pending.length || tab.injectedPrompts.length || !canLaunchTab(get(), tab)) {
          get().showToast(msg("请在空闲会话中单独执行 /usage"), "warn");
          return;
        }
      }
      const sourceSegments = tab.segments.length > 0 ? tab.segments : textToSegments(tab.draft);
      const btwSegments = stripBtwPrefixFromSegments(sourceSegments);
      if (btwSegments !== null) {
        if (!hasCapability(tab.harness, "chat.side")) {
          get().showToast(msg("当前运行环境不支持侧边会话"), "warn");
          return;
        }
        const btwAttachments = reindexAttachments(tab.attachments);
        const syncedBtwSegments = syncMentionLabels(btwSegments, btwAttachments);
        const btwLocalImages = attachmentsToUserImages(btwAttachments);
        const btwFallbackImages = btwLocalImages.length > 0 ? btwLocalImages : tab.images;
        const btwSerialized = serializeDraftForSend(syncedBtwSegments, btwAttachments, tab.cwd);
        const btwImages: ImagePayload[] =
          btwSerialized.images.length > 0
            ? btwSerialized.images
            : btwFallbackImages.map(({ mediaType, data }) => ({ mediaType, data }));

        if (rejectsImages(tab) && btwImages.length > 0) {
          get().showToast(msg("此运行环境不支持图片"), "warn");
          return;
        }

        const hasBtwPayload =
          Boolean(btwSerialized.text) ||
          btwImages.length > 0 ||
          btwAttachments.length > 0 ||
          hasDraftSegmentsContent(syncedBtwSegments);

        if (!hasBtwPayload) {
          mainComposerUndoRegistry.delete(tabId);
          set((current) =>
            withTab(current, tabId, (t) => ({
              ...t,
              draft: "",
              segments: [],
              attachments: [],
              images: [],
              composerHistory: null,
            })),
          );
          get().openSideChat(tabId);
          return;
        }

        if (
          isAcp(tab.harness) &&
          btwSerialized.text &&
          /^\/(?:btw|usage|rewind|fork|compact)(?:\s|$)/i.test(btwSerialized.text)
        ) {
          get().showToast(msg("请使用 Helm 界面操作此功能"), "warn");
          return;
        }

        const hasRichBtwAttachments =
          btwAttachments.length > 0 ||
          btwFallbackImages.length > 0 ||
          btwSegments.some((seg) => seg.type === "mention");

        if (!canLaunchTab(get(), tab)) {
          if (hasRichBtwAttachments) {
            const reason = tabUnavailableReason(get(), tab);
            if (reason) get().showToast(reason, "warn");
            return;
          }
          const draftHandoff = splitBtwSegmentsForDraft(btwSegments);
          mainComposerUndoRegistry.delete(tabId);
          set((current) => {
            const cleared = withTab(current, tabId, (t) => ({
              ...t,
              draft: "",
              segments: [],
              attachments: [],
              images: [],
              composerHistory: null,
            }));
            const panels = withPanels(current, tabId, (sidePanel, rightPanel, cwd) => {
              const resolved = resolveBtwTargetThreadInPanels(
                sidePanel,
                rightPanel,
                cwd,
                tab.harness,
                draftHandoff,
                inheritSideChatPermissions(current, tab),
              );
              return { sidePanel: resolved.sidePanel, rightPanel: resolved.rightPanel };
            });
            return { ...cleared, ...panels };
          });
          return;
        }

        const prevMainComposer = hasRichBtwAttachments
          ? {
              draft: tab.draft,
              segments: tab.segments,
              attachments: tab.attachments,
              images: tab.images,
              composerHistory: tab.composerHistory ?? null,
            }
          : undefined;
        let targetThreadId = "";
        mainComposerUndoRegistry.delete(tabId);
        set((current) => {
          const cleared = withTab(current, tabId, (t) => ({
            ...t,
            draft: "",
            segments: [],
            attachments: [],
            images: [],
            composerHistory: null,
          }));
          const panels = withPanels(current, tabId, (sidePanel, rightPanel, cwd) => {
            const resolved = resolveBtwTargetThreadInPanels(
              sidePanel,
              rightPanel,
              cwd,
              tab.harness,
              undefined,
              inheritSideChatPermissions(current, tab),
            );
            targetThreadId = resolved.threadId;
            return { sidePanel: resolved.sidePanel, rightPanel: resolved.rightPanel };
          });
          return { ...cleared, ...panels };
        });

        await get().sendSideChat(btwSerialized.text, tabId, targetThreadId, {
          displayText: btwSerialized.displayText,
          images: btwImages,
          localImages: btwFallbackImages,
          attachments: btwAttachments,
          segments: syncedBtwSegments,
          ...(prevMainComposer ? { restoreMainComposer: prevMainComposer } : {}),
        });
        return;
      }
      if (isAcp(tab.harness) && (
        /^\/(?:rewind|fork)(?:\s|$)/i.test(trimmedDraft) ||
        (/^\/usage(?:\s|$)/i.test(trimmedDraft) &&
          !(trimmedDraft.toLowerCase() === "/usage" && supportsUsage(tab.harness, tab.chat.acp?.commands)))
      )) {
        get().showToast(msg("请使用 Helm 界面操作此功能"), "warn");
        return;
      }

      const normalizedTabAttachments = reindexAttachments(tab.attachments);
      const normalizedTabSegments = syncMentionLabels(tab.segments, normalizedTabAttachments);
      const { text, images: payloadImages, displayText } = serializeDraftForSend(
        normalizedTabSegments,
        normalizedTabAttachments,
        tab.cwd,
      );
      if (!text && payloadImages.length === 0) return;
      if (!canLaunchTab(state, tab)) return;
      if (rejectsImages(tab) && payloadImages.length > 0) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      if (
        tab.chat.status === "running" ||
        tab.chat.status === "starting" ||
        tab.injectedPrompts.length > 0
      ) {
        const prepared = prepareDraftForQueue(normalizedTabSegments, normalizedTabAttachments, tab.cwd);
        if (prepared.hasContent) {
          mainComposerUndoRegistry.delete(tabId);
          set((current) =>
            withTab(current, tabId, (t) => {
              const nextQueuedImages =
                prepared.images.length > 0 || t.task?.queuedImages
                  ? [...(t.task?.queuedImages ?? t.queuedPrompts.map(() => [])), prepared.images]
                  : undefined;
              const nextQueuedAttachments =
                prepared.attachments.length > 0 || t.task?.queuedAttachments
                  ? [
                      ...(t.task?.queuedAttachments ??
                        t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
                      prepared.attachments,
                    ]
                  : undefined;
              return {
                ...t,
                draft: "",
                segments: [],
                attachments: [],
                images: [],
                composerHistory: null,
                queuedPrompts: appendQueuedPrompt(
                  t.queuedPrompts,
                  prepared.promptText,
                  prepared.attachments.length > 0,
                ),
                ...(nextQueuedImages || nextQueuedAttachments
                  ? {
                      task: {
                        ...t.task,
                        ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                        ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                      },
                    }
                  : {}),
              };
            }, tab.queuedPrompts.length),
          );
        }
        return;
      }
      if (tab.chat.pending.length > 0) return;

      const prevDraft = segmentsToPlainText(normalizedTabSegments) || tab.draft;
      const prevSegments = normalizedTabSegments;
      const prevAttachments = normalizedTabAttachments;
      const prevImages = tab.images;
      const prevComposerHistory = tab.composerHistory ?? null;
      const localImages = attachmentsToUserImages(prevAttachments);

      const optimisticPrompt = !tab.live ? (displayText || prevDraft.trim() || null) : null;
      // ACP can reject a cached selection after process launch, before the
      // first prompt is accepted. Preserve any newer input typed meanwhile.
      const restoreUnsentDraft = (userItemId?: string) => {
        set((current) => withTab(current, tabId, (t) => {
          let chat = removeUnsentUser(t.chat, userItemId);
          if (t.draft || t.segments.length || t.attachments.length || t.images.length) {
            const unsent = { draft: prevDraft, segments: prevSegments, attachments: prevAttachments, images: prevImages };
            if (preparation.cancelled) {
              // Leave new typing in place and keep the displaced draft reachable with ArrowDown.
              const composerHistory = t.composerHistory ?? preserveDisplacedDraftOnRecall(
                collectPromptHistory(tab.chat.items), null, unsent, t,
              );
              return { ...t, startingPrompt: null, composerHistory };
            }
            // Keep the user's new input in place. The rejected draft can be
            // recalled explicitly, without becoming a queued or sent prompt.
            if (chat.items.at(-1)?.kind !== "notice") {
              chat = reduceChat(chat, { kind: "local_notice", level: "warn", text: msg("会话未就绪，请重新发送") }, Date.now());
            }
            const items = chat.items.map((item, index) => index === chat.items.length - 1 && item.kind === "notice"
              ? { ...item, unsent } : item);
            return { ...t, chat: { ...chat, items }, startingPrompt: null };
          }
          return {
            ...t, chat, draft: prevDraft, segments: prevSegments, attachments: prevAttachments,
            images: prevImages, composerHistory: prevComposerHistory, startingPrompt: null,
          };
        }));
      };

      const preparation = prepareMainPrompt(tabId, restoreUnsentDraft);
      try {
        mainComposerUndoRegistry.delete(tabId);
        set((current) =>
          withTab(current, tabId, (t) => ({
            ...t,
            draft: "",
            segments: [],
            attachments: [],
            images: [],
            composerHistory: null,
            lastError: false,
            restoring: false,
            task:startTask(t,Date.now()),
            startingPrompt: optimisticPrompt,
            sending: "waiting",
            chat: { ...t.chat, status: "starting" },
          })),
        );

        let prefetchedCapture: Promise<WorkspaceTreeCapture | null> | undefined;
        if (tab.live && (tab.authStale || tab.lastQuotaOrAuthError)) {
          await ensureFreshAuthBeforeSend(tabId);
        }
        if (preparation.cancelled) return;
        if (!get().tabs[tabId]?.live) {
          const started = await startLiveProcess(tabId, (cwd) => {
            prefetchedCapture = prefetchTurnCapture(cwd);
          });
          if (preparation.cancelled) return;
          if (!started || get().tabs[tabId]?.chat.interruptRequested) {
            restoreUnsentDraft();
            return;
          }
        }
        flushEvents();
        if (!get().tabs[tabId]?.live) {
          restoreUnsentDraft();
          return;
        }
        const now = Date.now();
        set((current) =>
          withTab(current, tabId, (t) => ({
            ...t,
            startingPrompt: null,
            lastActiveAt: now,
            updatedAt: now,
            chat: reduceChat(
              t.chat,
              {
                kind: "local_user",
                text: displayText,
                images: localImages.length > 0 ? localImages : prevImages,
                ...(prevAttachments.length > 0 ? { attachments: prevAttachments } : {}),
                ...(prevSegments.length > 0 ? { segments: prevSegments } : {}),
                timestamp: now,
              },
              now,
            ),
          })),
        );
        const userItem = get().tabs[tabId]?.chat.items.at(-1);
        if (userItem?.kind === "user") preparation.provisionalItems.add(userItem);
        await triggerTurnStartCapture(tabId, displayText || text, undefined, prefetchedCapture);
        if (preparation.cancelled) return;
        if (!await sendPreparedPrompt(tab, text, payloadImages, preparation, false) && !preparation.cancelled) {
          restoreUnsentDraft(userItem?.id);
        }
      } finally {
        finishPreparingPrompt(tabId, preparation);
      }
    },

    stop: async (target) => {
      flushEvents();
      const tabId = target ?? get().activeTabId;
      if (!tabId) return;
      const tab = get().tabs[tabId];
      if (!tab) return;
      const preparation = preparingMainPrompts.get(tabId);
      const previousStop = mainStopsInFlight.get(tabId);
      if (previousStop && !preparation) return;
      if (preparation || mainStarting.has(tabId) || mainStartsInFlight.has(tabId)) {
        // Initialization can finish after a prompt has already been written.
        const beforeSend = preparation ? !preparation.dispatched : tab.chat.status === "starting";
        if (preparation) {
          preparation.cancelled = true;
          if (beforeSend) preparation.capture.abort();
          preparation.onCancel();
          preparingMainPrompts.delete(tabId);
        }
        const launch = mainStartsInFlight.get(tabId);
        if (launch) launch.cancelled = true;
        cancelledMainProcesses.add(tabId);
        mainStarting.delete(tabId);
        set(state => withTab(state, tabId, t => {
          const current = beforeSend && preparation ? discardUnsentItems(t.chat, preparation) : t.chat;
          const chat = reduceChat(current, { kind: "local_cancel", beforeSend }, Date.now());
          const end = chat.items.at(-1);
          if (preparation?.dispatched && end?.kind === "turn_end" && end.id === chat.syntheticInterruptedTurnEndId) {
            preparation.provisionalItems.add(end);
          }
          return {
            ...restoreInjectedFields(t), live: false, restoring: false, startingPrompt: null, sending: undefined, lastError: false,
            task: { ...t.task, paused: true }, chat,
          };
        }));
        const stopProcess = () => stopMainProcessAndWait(tabId, tab.harness);
        const stopping = (async () => {
          await previousStop?.catch(() => undefined);
          // A launch may still be resolving the executable/environment before registering a process.
          const initialStop = stopProcess();
          if (launch) {
            await initialStop.catch(() => undefined);
            await launch.promise;
            await stopProcess();
          } else await initialStop;
          flushEvents();
        })().catch(error => {
          notice(tabId, msg("无法结束进程：{error}", { error: errorText(error) }));
          throw error;
        });
        mainStopsInFlight.set(tabId, stopping);
        // Keep failed cleanup as a barrier: a new send must never overlap an unconfirmed stop.
        void stopping.then(() => {
          if (mainStopsInFlight.get(tabId) === stopping) {
            mainStopsInFlight.delete(tabId);
            notifyScheduleWake();
          }
        }, () => undefined);
        await stopping.catch(() => undefined);
        return;
      }
      const hadInjected = Boolean(tab && tab.injectedPrompts.length > 0);
      const isInterruptible = Boolean(
        tab?.live &&
          (tab.chat.status === "running" ||
            tab.chat.status === "starting" ||
            tab.chat.pending.length > 0 ||
            hadInjected),
      );
      if (!isInterruptible) {
        if (hadInjected) {
          set((state) => withTab(state, tabId, (t) => ({ ...t, injectedPrompts: [], injectedIds: undefined, injectedImages: undefined, injectedAttachments: undefined })));
        }
        dispatchLocal(tabId, { kind: "local_interrupt", active: false });
        return;
      }
      if (hadInjected && tab!.chat.status === "idle" && tab!.chat.pending.length === 0) {
        set((state) => withTab(state, tabId, (t) => ({ ...t, injectedPrompts: [], injectedIds: undefined, injectedImages: undefined, injectedAttachments: undefined })));
      }
      set(state=>withTab(state,tabId,t=>({...t,task:{...t.task,paused:true}})));
      dispatchLocal(tabId, { kind: "local_interrupt", active: true });
      try {
        if (tab && isAcp(tab.harness)) await bridge.acpCancel(tabId);
        else await bridge.interrupt(tabId);
      } catch (error) {
        if ((error as { code?: string })?.code === "not_running") {
          set(state => withTab(state, tabId, t => ({
            ...t, live: false, restoring: false, startingPrompt: null,
            chat: reduceChat(t.chat, { kind: "local_cancel" }, Date.now()),
          })));
          return;
        }
        dispatchLocal(tabId, { kind: "local_interrupt", active: false });
        set(state=>withTab(state,tabId,t=>({...t,task:{...t.task,paused:false}})));
        if (get().tasksOpen) get().showToast(errorText(error),"error");
        notice(tabId, msg("无法中断：{error}", { error: errorText(error) }));
      }
    },

    setMode: async (mode) => {
      const tabId = get().activeTabId;
      if (!tabId) {
        set((state) => ({
          welcomeTab: {
            ...state.welcomeTab,
            mode,
            chat: reduceChat(state.welcomeTab.chat, { kind: "local_mode", mode }, Date.now()),
          },
        }));
        return;
      }
      const isLive = Boolean(get().tabs[tabId]?.live);
      set((state) => withTab(state, tabId, (tab) => ({ ...tab, mode })));
      if (!isLive) {
        dispatchLocal(tabId, { kind: "local_mode", mode });
        return;
      }
      try {
        await bridge.setPermissionMode(tabId, mode);
        dispatchLocal(tabId, { kind: "local_mode", mode });
      } catch (error) {
        notice(tabId, msg("无法切换权限模式：{error}", { error: errorText(error) }));
      }
    },

    setModel: async (model) => {
      const tabId = get().activeTabId;
      const computeNextFast = (state: AppState, currentTab: TabState): boolean | undefined => {
        if (!currentTab.fastMode) return currentTab.fastMode;
        const catalog = resolveCatalogModels({
          tabInit: currentTab.chat.init,
          lastInit: state.lastInit,
          initModelCache: state.initModelCache,
          provider: state.provider,
          guardEnabled: state.guardEnabled,
        });
        const entry = catalog.find((item) => item.value === (model ?? "default"));
        return modelSupportsFastMode(entry, currentTab.chat.init ?? state.lastInit) ? currentTab.fastMode : false;
      };
      if (!tabId) {
        set((state) => {
          const currentTab = state.welcomeTab;
          const nextFast = computeNextFast(state, currentTab);
          const nextTab: TabState = { ...currentTab, model, fastMode: nextFast, modelTouched: true };
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model,
              effort: currentTab.effort,
              ...(nextFast !== undefined ? { fastMode: nextFast } : {}),
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { welcomeTab: nextTab, recentModelPrefs };
        });
        return;
      }
      const prevTab = get().tabs[tabId];
      const wasFast = Boolean(prevTab?.fastMode);
      set((state) => {
        const currentTab = state.tabs[tabId];
        if (!currentTab) return {};
        const nextFast = computeNextFast(state, currentTab);
        const nextTab: TabState = { ...currentTab, model, fastMode: nextFast, modelTouched: true };
        const tabs = { ...state.tabs, [tabId]: nextTab };
        if (isUntouchedNewChat(currentTab)) {
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model,
              effort: currentTab.effort,
              ...(nextFast !== undefined ? { fastMode: nextFast } : {}),
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { tabs, recentModelPrefs };
        }
        return { tabs };
      });
      const updatedTab = get().tabs[tabId];
      if (updatedTab?.live) {
        try {
          await bridge.setModel(tabId, model);
          if (wasFast && !updatedTab.fastMode && bridge.setFastMode) {
            await bridge.setFastMode(tabId, false).catch(() => undefined);
          }
        } catch (error) {
          notice(tabId, msg("无法切换模型：{error}", { error: errorText(error) }));
        }
      }
    },

    setFastMode: async (enabled) => {
      const tabId = get().activeTabId;
      if (!tabId) {
        set((state) => {
          const currentTab = state.welcomeTab;
          const nextTab: TabState = { ...currentTab, fastMode: enabled, fastModeTouched: true };
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model: currentTab.model,
              effort: currentTab.effort,
              fastMode: enabled,
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { welcomeTab: nextTab, recentModelPrefs };
        });
        return;
      }
      set((state) => {
        const currentTab = state.tabs[tabId];
        if (!currentTab) return {};
        const nextTab: TabState = { ...currentTab, fastMode: enabled, fastModeTouched: true };
        const tabs = { ...state.tabs, [tabId]: nextTab };
        if (isUntouchedNewChat(currentTab)) {
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model: currentTab.model,
              effort: currentTab.effort,
              fastMode: enabled,
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { tabs, recentModelPrefs };
        }
        return { tabs };
      });
      const tab = get().tabs[tabId];
      if (tab?.live) {
        let appliedLive = false;
        if (bridge.setFastMode) {
          try {
            appliedLive = await bridge.setFastMode(tabId, enabled);
          } catch {
            appliedLive = false;
          }
        }
        if (!appliedLive) {
          dispatchLocal(tabId, { kind: "local_status", status: "exited" });
          await bridge.stopSession(tabId);
          set((state) =>
            withTab(state, tabId, (t) => ({
              ...restoreInjectedFields(t),
              live: false,
            })),
          );
          notice(tabId, msg("快速模式将在下一条消息生效（会话以 --resume 续接）"), "info");
        }
      }
    },

    setEffort: async (effort) => {
      const tabId = get().activeTabId;
      if (!tabId) {
        set((state) => {
          const currentTab = state.welcomeTab;
          const nextTab: TabState = { ...currentTab, effort, effortTouched: true };
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model: currentTab.model,
              effort,
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { welcomeTab: nextTab, recentModelPrefs };
        });
        return;
      }
      set((state) => {
        const currentTab = state.tabs[tabId];
        if (!currentTab) return {};
        const nextTab: TabState = { ...currentTab, effort, effortTouched: true };
        const tabs = { ...state.tabs, [tabId]: nextTab };
        if (isUntouchedNewChat(currentTab)) {
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model: currentTab.model,
              effort,
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { tabs, recentModelPrefs };
        }
        return { tabs };
      });
      const tab = get().tabs[tabId];
      if (tab?.live) {
        dispatchLocal(tabId, { kind: "local_status", status: "exited" });
        await bridge.stopSession(tabId);
        set((state) =>
          withTab(state, tabId, (t) => ({
            ...restoreInjectedFields(t),
            live: false,
          })),
        );
        notice(tabId, msg("思考强度将在下一条消息生效（会话以 --resume 续接）"), "info");
      }
    },

    respond: async (requestId, decision, remember, target, threadId) => {
      flushEvents();
      const tabId = target ?? get().activeTabId;
      if (!tabId) return;
      const pending = threadId
        ? get().sideChats[tabId]?.threads.find((item) => item.id === threadId)?.chat.pending
        : get().tabs[tabId]?.chat.pending;
      const request = pending?.find((item) => item.requestId === requestId);
      if (!request || request.acpOptions || replies.has(request)) return;
      replies.add(request);
      const processId = threadId ? sideChatProcessId(tabId, threadId) : tabId;
      try {
        await bridge.respondPermission(processId, requestId, decision, remember);
        const currentPending = threadId
          ? get().sideChats[tabId]?.threads.find((item) => item.id === threadId)?.chat.pending
          : get().tabs[tabId]?.chat.pending;
        if (!currentPending?.includes(request)) return;
        if (threadId) {
          dispatchSideChatLocal(tabId, threadId, { kind: "local_resolve", requestId });
          if (decision.behavior === "deny") {
            dispatchSideChatLocal(tabId, threadId, { kind: "local_denied", toolUseId: request.toolUseId });
          }
        } else {
          dispatchLocal(tabId, { kind: "local_resolve", requestId });
          if (decision.behavior === "deny") {
            dispatchLocal(tabId, { kind: "local_denied", toolUseId: request.toolUseId });
          }
        }
      } catch (error) {
        replies.delete(request);
        if (get().tasksOpen) get().showToast(errorText(error), "error");
        if (threadId) {
          dispatchSideChatLocal(tabId, threadId, {
            kind: "local_notice",
            level: "error",
            text: msg("无法回复权限请求：{error}", { error: errorText(error) }),
          });
        } else {
          notice(tabId, msg("无法回复权限请求：{error}", { error: errorText(error) }));
        }
      }
    },

    updateSettings: (patch) => {
      const next = { ...get().settings, ...patch };
      saveSettings(next);
      set({ settings: next });
    },

    setSettingsOpen: (open, section) => {
      set({ settingsOpen: open, ...(open ? { settingsSection: section ?? "general" } : {}) });
      if (open) void get().refreshHarnessStatus();
    },

    notify: (text, level = "error") => {
      const tabId = get().activeTabId;
      if (tabId) notice(tabId, text, level);
    },

    showToast: (text, level = "info", action) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      const id = ++toastSeq;
      set({ toast: { id, text: trimmed, level, action } });
      toastTimer = setTimeout(() => {
        toastTimer = null;
        set((state) => (state.toast?.id === id ? { toast: null } : {}));
      }, action ? 7000 : 2600);
    },

    dismissToast: () => {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      set({ toast: null });
    },

    stopProcess: async (tabId) => {
      mainStarting.delete(tabId);
      const acp = isAcp(get().tabs[tabId]?.harness ?? "claude");
      let stopped = true;
      const panel = get().sideChats[tabId];
      if (panel) {
        const liveThreads = panel.threads.filter((t) => t.live || (acp && t.acpSessionId));
        for (const thread of liveThreads) {
          dispatchSideChatLocal(tabId, thread.id, { kind: "local_status", status: "exited" });
          set((state) => withSideChatThread(state, tabId, thread.id, (t) => ({ ...restoreSideInjectedFields(t), live: false, startToken: undefined, acpReady: false, acpWaitingPrompt: false, switchingPermission: false })));
          try {
            const processId = sideChatProcessId(tabId, thread.id);
            settleSideInitWaiter(processId, "cancelled");
            if (acp) {
              if (!await stopSideProcessAndWait(processId)) stopped = false;
              await sideAttachInFlight.get(processId);
            } else await bridge.stopSession(processId);
          } catch {
            stopped = false;
            // ignore secondary side-chat stop errors
          }
        }
      }
      if (!get().tabs[tabId]?.live && !acp) {
        restoreInjectedPromptsToQueue(tabId);
        return stopped;
      }
      dispatchLocal(tabId, { kind: "local_status", status: "exited" });
      set((state) =>
        withTab(state, tabId, (tab) => ({
          ...restoreInjectedFields(tab),
          live: false,
          restoring: false,
          startingPrompt: null,
        })),
      );
      try {
        if (acp) {
          if (!await bridge.acpStopWait(tabId)) stopped = false;
        } else await bridge.stopSession(tabId);
      } catch (error) {
        stopped = false;
        notice(tabId, msg("无法结束进程：{error}", { error: errorText(error) }));
      }
      return stopped;
    },

    toggleSideChat: (tabId) => {
      get().toggleRightPanel(tabId);
    },

    openSideChat: (tabId) => {
      let mainId = tabId ?? get().activeTabId;
      const current = mainId && mainId !== WELCOME_TAB_ID ? get().tabs[mainId] : get().welcomeTab;
      if (!current || !hasCapability(current.harness, "chat.side")) return;
      if (mainId === WELCOME_TAB_ID || !mainId) {
        const promotedId = promoteWelcomeTab();
        if (!promotedId) {
          get().showToast(msg("请先选择一个项目文件夹"), "warn");
          return;
        }
        mainId = promotedId;
      }
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      if (!mainId || !mainTab) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel, cwd) => {
          const existingSideTab =
            rightPanel.tabs.find((t) => t.id === rightPanel.activeId && t.kind === "side_chat") ??
            rightPanel.tabs.find((t) => t.kind === "side_chat");
          if (existingSideTab && existingSideTab.threadId) {
            return {
              sidePanel: { ...sidePanel, open: true, activeId: existingSideTab.threadId },
              rightPanel: {
                ...rightPanel,
                open: true,
                fullscreenMainActive: false,
                activeId: existingSideTab.id,
              },
            };
          }
          const thread = makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), mainTab.harness, inheritSideChatPermissions(state, mainTab));
          const rt = rightTabForThread(thread);
          const hasLoneLauncher =
            rightPanel.tabs.length === 1 && rightPanel.tabs[0].kind === "launcher";
          return {
            sidePanel: {
              ...sidePanel,
              open: true,
              activeId: thread.id,
              threads: [...sidePanel.threads, thread],
            },
            rightPanel: {
              ...rightPanel,
              open: true,
              fullscreenMainActive: false,
              activeId: rt.id,
              tabs: hasLoneLauncher ? [rt] : [...rightPanel.tabs, rt],
            },
          };
        }),
      );
    },

    closeSideChat: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => ({
          sidePanel: { ...sidePanel, open: false, fullscreen: false },
          rightPanel: {
            ...rightPanel,
            open: false,
            fullscreen: false,
            fullscreenMainActive: false,
          },
        })),
      );
    },

    setSideChatFullscreen: (fullscreen, tabId) => {
      get().setRightPanelFullscreen(fullscreen, tabId);
    },

    toggleSideChatFullscreen: (tabId) => {
      get().toggleRightPanelFullscreen(tabId);
    },

    createSideChatThread: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      if (!mainId || !mainTab || !hasCapability(mainTab.harness, "chat.side")) return null;
      const existing = get().sideChats[mainId];
      const existingThreads = existing ? existing.threads : [];
      const thread = makeSideChatThread(mainTab.cwd, nextSideChatIndex(existingThreads), mainTab.harness, inheritSideChatPermissions(get(), mainTab));
      const rt = rightTabForThread(thread);
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const hasLoneLauncher =
            rightPanel.tabs.length === 1 && rightPanel.tabs[0].kind === "launcher";
          return {
            sidePanel: {
              ...sidePanel,
              open: true,
              activeId: thread.id,
              threads: [...sidePanel.threads, thread],
            },
            rightPanel: {
              ...rightPanel,
              open: true,
              fullscreenMainActive: false,
              activeId: rt.id,
              tabs: hasLoneLauncher ? [rt] : [...rightPanel.tabs, rt],
            },
          };
        }),
      );
      return thread.id;
    },

    selectSideChatThread: (threadId, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          if (!sidePanel.threads.some((t) => t.id === threadId)) {
            return { sidePanel, rightPanel };
          }
          const matchingRt = rightPanel.tabs.find((t) => t.kind === "side_chat" && t.threadId === threadId);
          return {
            sidePanel: { ...sidePanel, activeId: threadId },
            rightPanel: matchingRt
              ? { ...rightPanel, fullscreenMainActive: false, activeId: matchingRt.id }
              : rightPanel,
          };
        }),
      );
    },

    closeSideChatThread: (threadId, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panels = ensurePanels(get(), mainId);
      const matchingRt = panels.rightPanel.tabs.find(
        (t) => t.kind === "side_chat" && t.threadId === threadId,
      );
      if (matchingRt) {
        get().closeRightTab(matchingRt.id, mainId);
        return;
      }
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const idx = panel.threads.findIndex((t) => t.id === threadId);
      if (idx < 0) return;
      const target = panel.threads[idx];
      if (!confirmCloseSideChat(target)) return;
      sideChatUndoRegistry.delete(sideChatUndoKey(mainId, threadId));
      if (target.live || target.acpSessionId) void closeSideProcess(mainId, target, get().tabs[mainId]?.harness ?? "claude");
      set((state) =>
        withSideChatPanel(state, mainId, (current) => {
          const removeIdx = current.threads.findIndex((t) => t.id === threadId);
          if (removeIdx < 0) return current;
          const remaining = current.threads.filter((t) => t.id !== threadId);
          if (remaining.length === 0) {
            return { ...current, open: false, fullscreen: false, activeId: "", threads: [] };
          }
          let nextActiveId = current.activeId;
          if (current.activeId === threadId) {
            const adjacentIdx = Math.min(removeIdx, remaining.length - 1);
            nextActiveId = remaining[adjacentIdx].id;
          }
          return { ...current, activeId: nextActiveId, threads: remaining };
        }),
      );
      offerClosedSideQueue(mainId, target);
    },

    setSideChatDraft: (text, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withSideChatThread(state, mainId, threadId, (t) => ({
          ...t,
          draft: text,
          sideChatHistory: null,
        })),
      );
    },

    applySideChatHistory: (draft, history, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withSideChatThread(state, mainId, threadId, (t) => {
          rememberHydratedAttachments(t.attachments ?? []);
          rememberHydratedAttachments(t.sideChatHistory?.savedDraft.attachments ?? []);
          const merged = mergeHydratedAttachments(draft.attachments, [
            t.attachments ?? [],
            t.sideChatHistory?.savedDraft.attachments ?? [],
          ]);
          return {
            ...t,
            draft: draft.draft,
            attachments: merged.attachments,
            quotes: draft.quotes.map((q) => ({ ...q })),
            sideChatHistory: history,
          };
        }),
      );
    },

    applySideChatUndoSnapshot: (snapshot, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withSideChatThread(state, mainId, threadId, (t) => {
          const merged = mergeHydratedAttachments(snapshot.attachments, [
            t.attachments ?? [],
            t.sideChatHistory?.savedDraft.attachments ?? [],
          ]);
          return {
            ...t,
            draft: snapshot.draft,
            attachments: merged.attachments,
            quotes: snapshot.quotes.map((q) => ({ ...q })),
            sideChatHistory: null,
          };
        }),
      );
    },

    askInSideChat: (rawText, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      const text = normalizeQuotedText(rawText);
      if (!mainId || !mainTab || !text || !hasCapability(mainTab.harness, "chat.side")) return;
      const quote: SideChatQuote = {
        id: `side-quote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        text,
      };
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel, cwd) => {
          const isEmptyThread = (thread: SideChatThread | undefined): thread is SideChatThread =>
            Boolean(
              thread &&
                thread.chat.items.length === 0 &&
                !thread.live &&
                thread.chat.status === "idle" &&
                !(thread.queuedPrompts?.length) &&
                !(thread.injectedPrompts?.length),
            );

          const activeRt = rightPanel.tabs.find((t) => t.id === rightPanel.activeId && t.kind === "side_chat");
          const activeThread = activeRt?.threadId
            ? sidePanel.threads.find((t) => t.id === activeRt.threadId)
            : undefined;

          let reusableRt: RightWorkbenchTab | undefined;
          let reusableThread: SideChatThread | undefined;
          if (activeRt && isEmptyThread(activeThread)) {
            reusableRt = activeRt;
            reusableThread = activeThread;
          } else {
            for (const rt of rightPanel.tabs) {
              if (rt.kind !== "side_chat" || !rt.threadId) continue;
              const candidate = sidePanel.threads.find((t) => t.id === rt.threadId);
              if (isEmptyThread(candidate)) {
                reusableRt = rt;
                reusableThread = candidate;
                break;
              }
            }
          }

          if (reusableRt && reusableThread) {
            const targetId = reusableThread.id;
            return {
              sidePanel: {
                ...sidePanel,
                open: true,
                activeId: targetId,
                threads: sidePanel.threads.map((t) =>
                  t.id === targetId
                    ? {
                        ...t,
                        quotes: [...(t.quotes ?? []), quote],
                        sideChatHistory: null,
                        focusSeq: (t.focusSeq ?? 0) + 1,
                      }
                    : t,
                ),
              },
              rightPanel: {
                ...rightPanel,
                open: true,
                fullscreenMainActive: false,
                activeId: reusableRt.id,
              },
            };
          }

          const thread: SideChatThread = {
            ...makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), mainTab.harness, inheritSideChatPermissions(state, mainTab)),
            quotes: [quote],
            focusSeq: 1,
          };
          const rt = rightTabForThread(thread);
          const hasLoneLauncher =
            rightPanel.tabs.length === 1 && rightPanel.tabs[0].kind === "launcher";
          return {
            sidePanel: {
              ...sidePanel,
              open: true,
              activeId: thread.id,
              threads: [...sidePanel.threads, thread],
            },
            rightPanel: {
              ...rightPanel,
              open: true,
              fullscreenMainActive: false,
              activeId: rt.id,
              tabs: hasLoneLauncher ? [rt] : [...rightPanel.tabs, rt],
            },
          };
        }),
      );
    },

    removeSideChatQuote: (quoteId, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withSideChatThread(state, mainId, threadId, (t) => ({
          ...t,
          quotes: (t.quotes ?? []).filter((quote) => quote.id !== quoteId),
          sideChatHistory: null,
        })),
      );
    },

    addSideChatAttachments: (attachments, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      if (!mainId || !mainTab) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const targetThread = panel.threads.find((t) => t.id === targetId);
      if (!targetThread) return;
      const supportsImages = !rejectsSideChatImages(mainTab, targetThread);
      const supportsFiles = hasCapability(mainTab.harness, "chat.files");
      if (!supportsImages && attachments.some((item) => item.kind === "image")) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
      }
      if (!supportsFiles && attachments.some((item) => item.kind !== "image")) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
      }
      const valid = attachments.filter((item) =>
        item.kind === "image" ? supportsImages && Boolean(item.mediaType && item.data) : supportsFiles,
      );
      if (valid.length === 0) return;
      set((state) =>
        withSideChatThread(state, mainId, targetId, (t) => ({
          ...t,
          attachments: normalizeAttachments(t.attachments ?? [], valid),
          sideChatHistory: null,
        })),
      );
    },

    removeSideChatAttachment: (attachmentId, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withSideChatThread(state, mainId, threadId, (t) => ({
          ...t,
          attachments: reindexAttachments(
            (t.attachments ?? []).filter((item) => item.id !== attachmentId),
          ),
          sideChatHistory: null,
        })),
      );
    },

    setSideChoice: (mainId, threadId, key, value) => set(state =>
      withSideChatThread(state, mainId, threadId, thread => {
        if (thread.switchingPermission || isSideChatThreadBusy(thread)) return thread;
        if (key === "effort") return { ...thread, effort: value || undefined };
        if (key === "fast") return { ...thread, fastMode: value === "fast" || value === "true" };
        const next = { ...thread, model: value || undefined };
        if (thread.live && thread.chat.harness === "claude") return next;
        const tab = state.tabs[mainId];
        if (tab) {
          const opts = sideChatOptions(state, tab, next);
          if (thread.effort && !opts.effort) next.effort = undefined;
          if (!opts.supportsFast) next.fastMode = undefined;
        }
        return next;
      })),

    setSidePermission: async (mainId, threadId, value) => {
      flushEvents();
      const tab = get().tabs[mainId];
      const thread = get().sideChats[mainId]?.threads.find(t => t.id === threadId);
      if (!tab || !thread || thread.switchingPermission || thread.chat.status === "starting") return;
      const permission = sideChatPermissionOptions(get(), tab, thread);
      const acp = isAcp(tab.harness);
      const nextTurbo = tab.harness === "antigravity" && value === ACP_TURBO_MODE;
      if (acp) {
        if (!nextTurbo && !permission.modeOption?.options.some(item => item.value === value)) return;
        const busy = thread.chat.status === "running" || thread.chat.pending.length > 0 || (thread.injectedPrompts?.length ?? 0) > 0;
        if (thread.live && (!thread.acpReady || (busy && (tab.harness === "codex" || permission.turbo || nextTurbo)))) return;
      } else if (!["default", "auto", "acceptEdits", "plan", "bypass"].includes(value)) return;
      if (value === (acp ? permission.value : permission.claudeMode)) return;
      const patch = acp
        ? { acpConfig: { ...thread.acpConfig, [permission.configId]: value } }
        : { mode: value as UiMode };
      const apply = (t: SideChatThread): SideChatThread => ({
        ...t, ...patch,
        chat: !acp ? reduceChat(t.chat, { kind: "local_mode", mode: value as UiMode }, Date.now())
          : t.chat.acp ? { ...t.chat, acp: { ...t.chat.acp, configOptions: t.chat.acp.configOptions.map(option =>
            option.id === permission.configId ? { ...option, currentValue: value } : option) } } : t.chat,
      });
      if (!thread.live) {
        set(state => withSideChatThread(state, mainId, threadId, apply));
        return;
      }
      const processId = sideChatProcessId(mainId, threadId);
      const current = () => get().sideChats[mainId]?.threads.find(t => t.id === threadId);
      const sameProcess = () => current()?.live && current()?.startToken === thread.startToken;
      set(state => withSideChatThread(state, mainId, threadId, t => ({ ...t, switchingPermission: true })));
      try {
        if (acp && nextTurbo !== permission.turbo) {
          const stopped = await stopSideProcessAndWait(processId);
          if (!sameProcess()) return;
          set(state => withSideChatThread(state, mainId, threadId, t => ({
            ...(stopped ? apply(t) : t), live: false, acpReady: false,
            acpSkipPermissions: false, acpWaitingPrompt: false,
          })));
          if (!stopped) throw new Error(msg("会话进程尚未退出，暂无法切换权限模式"));
        } else {
          if (acp) await bridge.acpSetConfig(processId, permission.configId, value);
          else await bridge.setPermissionMode(processId, value as UiMode);
          if (!sameProcess()) return;
          set(state => withSideChatThread(state, mainId, threadId, apply));
        }
      } catch (error) {
        if (!current() || current()?.startToken !== thread.startToken) return;
        dispatchSideChatLocal(mainId, threadId, {
          kind: "local_notice", level: "warn", text: msg("切换权限模式失败：{error}", { error: errorText(error) }),
        });
      } finally {
        if (current() && current()?.startToken === thread.startToken) {
          set(state => withSideChatThread(state, mainId, threadId, t => ({ ...t, switchingPermission: false })));
        }
      }
    },

    sendSideChat: async (promptOverride, tabId, threadId, options) => {
      const state = get();
      const mainId = tabId ?? state.activeTabId;
      const mainTab = mainId ? state.tabs[mainId] : undefined;
      if (!mainId || !mainTab) return;

      if (!hasCapability(mainTab.harness, "chat.side")) return;
      let panel = state.sideChats[mainId];
      if (!panel || panel.threads.length === 0) {
        const createdId = get().createSideChatThread(mainId);
        if (!createdId) return;
        panel = get().sideChats[mainId];
      }
      if (!panel) return;
      const targetThread =
        (threadId ? panel.threads.find((t) => t.id === threadId) : undefined) ??
        panel.threads.find((t) => t.id === panel!.activeId) ??
        panel.threads[0];
      if (!targetThread || targetThread.switchingPermission || targetThread.chat.harness !== mainTab.harness) return;

      const resolvedThreadId = targetThread.id;
      const prevQuotes = targetThread.quotes ?? [];
      const useComposerPayload = promptOverride === undefined;
      const prevAttachments = useComposerPayload ? reindexAttachments(targetThread.attachments ?? []) : [];
      const prevLocalImages = useComposerPayload ? attachmentsToUserImages(prevAttachments) : [];
      const draftTrimmed = targetThread.draft.trim();
      const outgoingSegments: DraftSegment[] | undefined =
        useComposerPayload && prevQuotes.length > 0
          ? [
              ...prevQuotes.map((quote) => ({ type: "quote" as const, id: quote.id, text: quote.text })),
              ...textToSegments(draftTrimmed),
            ]
          : undefined;
      const serialized = useComposerPayload
        ? serializeDraftForSend(outgoingSegments ?? textToSegments(draftTrimmed), prevAttachments, mainTab.cwd)
        : undefined;
      const prompt = serialized?.text ?? promptOverride?.trim() ?? "";
      const payloadImages: ImagePayload[] = serialized?.images ?? options?.images ??
        (options?.localImages ?? attachmentsToUserImages(options?.attachments ?? []))
          .map(({ mediaType, data }) => ({ mediaType, data }));
      const localImages: UserImage[] = useComposerPayload
        ? prevLocalImages
        : options?.localImages && options.localImages.length > 0
          ? options.localImages
          : options?.attachments
            ? attachmentsToUserImages(options.attachments)
            : payloadImages.map((img, idx) => ({
                id: `side-img-${Date.now().toString(36)}-${idx}`,
                mediaType: img.mediaType,
                data: img.data,
              }));
      const itemAttachments = useComposerPayload
        ? (prevAttachments.length > 0 ? prevAttachments : undefined)
        : options?.attachments;
      const itemSegments = useComposerPayload ? outgoingSegments : options?.segments;
      const displayText = serialized?.displayText ?? options?.displayText ?? prompt;

      if (!prompt && payloadImages.length === 0) return;
      if (!canLaunchTab(get(), mainTab)) return;
      if (rejectsSideChatImages(mainTab, targetThread) && payloadImages.length > 0) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      if (!hasCapability(mainTab.harness, "chat.files") && itemAttachments?.some((item) => item.kind !== "image")) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
        return;
      }
      if (isAcp(mainTab.harness) && prompt && /^\/(?:btw|usage|rewind|fork|compact)(?:\s|$)/i.test(prompt)) {
        get().showToast(msg("请使用 Helm 界面操作此功能"), "warn");
        return;
      }
      const fromQueue = options?.fromQueue;
      const isBusy =
        targetThread.chat.status === "running" ||
        targetThread.chat.status === "starting" ||
        (targetThread.injectedPrompts?.length ?? 0) > 0;
      if (isBusy) {
        if (fromQueue) {
          if (fromQueue.restoreOnFailure !== false) {
            set((current) =>
              withSideChatThread(current, mainId, resolvedThreadId, (t) => {
                const prevQueue = t.queuedPrompts ?? [];
                const nextQueuedImages =
                  fromQueue.images.length > 0 || t.queuedImages
                    ? [fromQueue.images, ...(t.queuedImages ?? prevQueue.map(() => []))]
                    : undefined;
                const nextQueuedAttachments =
                  fromQueue.attachments.length > 0 || t.queuedAttachments
                    ? [
                        fromQueue.attachments,
                        ...(t.queuedAttachments ??
                          prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                      ]
                    : undefined;
                return {
                  ...t,
                  queuedPrompts: [fromQueue.prompt, ...prevQueue],
                  ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                  ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                };
              }, 0),
            );
          }
          return;
        }
        if (useComposerPayload) {
          const prepared = prepareDraftForQueue(
            outgoingSegments ?? textToSegments(draftTrimmed),
            prevAttachments,
            mainTab.cwd,
          );
          if (prepared.hasContent) {
            sideChatUndoRegistry.delete(sideChatUndoKey(mainId, resolvedThreadId));
            set((current) =>
              withSideChatThread(current, mainId, resolvedThreadId, (t) => {
                const prevQueue = t.queuedPrompts ?? [];
                const nextQueuedImages =
                  prepared.images.length > 0 || t.queuedImages
                    ? [...(t.queuedImages ?? prevQueue.map(() => [])), prepared.images]
                    : undefined;
                const nextQueuedAttachments =
                  prepared.attachments.length > 0 || t.queuedAttachments
                    ? [
                        ...(t.queuedAttachments ??
                          prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                        prepared.attachments,
                      ]
                    : undefined;
                return {
                  ...t,
                  draft: "",
                  quotes: [],
                  attachments: [],
                  sideChatHistory: null,
                  queuedPrompts: appendQueuedPrompt(
                    prevQueue,
                    prepared.promptText,
                    prepared.attachments.length > 0,
                  ),
                  ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                  ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                };
              }, (targetThread.queuedPrompts ?? []).length),
            );
          }
          return;
        }
        const queuedAttachments =
          itemAttachments && itemAttachments.length > 0
            ? normalizeAttachments([], itemAttachments)
            : localImages.length > 0
              ? imagesToAttachments(localImages)
              : [];
        const queuedImages = attachmentsToUserImages(queuedAttachments);
        set((current) =>
          withSideChatThread(current, mainId, resolvedThreadId, (t) => {
            const prevQueue = t.queuedPrompts ?? [];
            const nextQueuedImages =
              queuedImages.length > 0 || t.queuedImages
                ? [...(t.queuedImages ?? prevQueue.map(() => [])), queuedImages]
                : undefined;
            const nextQueuedAttachments =
              queuedAttachments.length > 0 || t.queuedAttachments
                ? [
                    ...(t.queuedAttachments ??
                      prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                    queuedAttachments,
                  ]
                : undefined;
            return {
              ...t,
              queuedPrompts: appendQueuedPrompt(prevQueue, prompt, queuedAttachments.length > 0),
              ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
              ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
            };
          }, (targetThread.queuedPrompts ?? []).length),
        );
        return;
      }
      if (targetThread.chat.pending.length > 0) {
        if (fromQueue && fromQueue.restoreOnFailure !== false) {
          set((current) =>
            withSideChatThread(current, mainId, resolvedThreadId, (t) => {
              const prevQueue = t.queuedPrompts ?? [];
              const nextQueuedImages =
                fromQueue.images.length > 0 || t.queuedImages
                  ? [fromQueue.images, ...(t.queuedImages ?? prevQueue.map(() => []))]
                  : undefined;
              const nextQueuedAttachments =
                fromQueue.attachments.length > 0 || t.queuedAttachments
                  ? [
                      fromQueue.attachments,
                      ...(t.queuedAttachments ??
                        prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                    ]
                  : undefined;
              return {
                ...t,
                queuedPrompts: [fromQueue.prompt, ...prevQueue],
                ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
              };
            }, 0),
          );
        }
        return;
      }

      const selection = sideChatOptions(state, mainTab, targetThread);
      const permission = sideChatPermissionOptions(state, mainTab, targetThread);
      const claudeModel = selection.model === "default" ? null : selection.model ?? null;
      const prevDraft = targetThread.draft;
      const prevSideChatHistory = targetThread.sideChatHistory ?? null;
      const prevTitle = targetThread.title;
      const fallbackRestoreDraft = useComposerPayload
        ? prevDraft
        : promptOverride.trim() || options?.displayText || prompt;
      const restoreDraftOnFailure = (t: SideChatThread): Partial<SideChatThread> => {
        if (fromQueue) {
          if (fromQueue.restoreOnFailure === false) return {};
          const prevQueue = t.queuedPrompts ?? [];
          const nextQueuedImages =
            fromQueue.images.length > 0 || t.queuedImages
              ? [fromQueue.images, ...(t.queuedImages ?? prevQueue.map(() => []))]
              : undefined;
          const nextQueuedAttachments =
            fromQueue.attachments.length > 0 || t.queuedAttachments
              ? [
                  fromQueue.attachments,
                  ...(t.queuedAttachments ??
                    prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                ]
              : undefined;
          return {
            queuedPrompts: [fromQueue.prompt, ...prevQueue],
            queuedIds: [nextQueuedPromptId(), ...ensureAlignedQueueIds(prevQueue, t.queuedIds)],
            ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
            ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
          };
        }
        if (useComposerPayload) {
          const restoredAttachments = prevAttachments.length > 0
            ? { attachments: normalizeAttachments(prevAttachments, t.attachments ?? []) }
            : {};
          if (t.draft.length > 0 || t.quotes?.length) return restoredAttachments;
          return {
            draft: prevDraft,
            ...(prevQuotes.length > 0 ? { quotes: prevQuotes } : {}),
            ...(prevSideChatHistory ? { sideChatHistory: prevSideChatHistory } : {}),
            ...restoredAttachments,
          };
        }
        if (hasSideChatThreadDraft(t)) return {};
        const hasMention = itemSegments?.some((seg) => seg.type === "mention") ?? false;
        if (!hasMention && itemSegments && itemSegments.some((seg) => seg.type === "quote")) {
          const split = splitBtwSegmentsForDraft(itemSegments);
          return {
            draft: split.draft,
            ...(split.quotes.length > 0 ? { quotes: split.quotes } : {}),
          };
        }
        return { draft: fallbackRestoreDraft };
      };
      const buildStartupFailurePatch = (
        current: AppState,
        threadPatch: Partial<SideChatThread> = {},
        unsentUserId?: string,
      ): Partial<AppState> => {
        const snapshot = options?.restoreMainComposer;
        const mainTabNow = current.tabs[mainId];
        const restoreMain = Boolean(
          snapshot &&
            mainTabNow &&
            mainTabNow.draft.length === 0 &&
            mainTabNow.segments.length === 0 &&
            mainTabNow.attachments.length === 0 &&
            mainTabNow.images.length === 0,
        );
        const mainPatch =
          restoreMain && snapshot
            ? withTab(current, mainId, (tab) => ({
                ...tab,
                draft: snapshot.draft,
                segments: snapshot.segments,
                attachments: snapshot.attachments,
                images: snapshot.images,
                composerHistory: snapshot.composerHistory,
              }))
            : {};
        const sidePatch = withPanels(current, mainId, (sp, rp) => ({
          sidePanel: {
            ...sp,
            threads: sp.threads.map((t) =>
              t.id === resolvedThreadId
                ? normalizeSideThreadQueuedIds({
                    ...t,
                    ...threadPatch,
                    ...(unsentUserId ? { chat: removeUnsentUser(t.chat, unsentUserId) } : {}),
                    title: prevTitle,
                    ...(restoreMain ? {} : restoreDraftOnFailure(t)),
                  })
                : t,
            ),
          },
          rightPanel: {
            ...rp,
            tabs: rp.tabs.map((rt) =>
              rt.kind === "side_chat" && rt.threadId === resolvedThreadId
                ? { ...rt, title: prevTitle }
                : rt,
            ),
          },
        }));
        return { ...mainPatch, ...sidePatch };
      };
      const titleSource = (useComposerPayload
        ? draftTrimmed || (prevQuotes[0] ? inlineQuotePreview(prevQuotes[0].text) : "")
        : displayText) || itemAttachments?.find((item) => item.kind !== "image")?.name || prompt ||
        (payloadImages.length > 0 ? msg("[{count} 张图片]", { count: payloadImages.length }) : "");
      const snippet = titleSource.replace(/\s+/g, " ").trim().slice(0, 18);
      const nextTitle = isDefaultSideChatTitle(targetThread.title) && snippet ? snippet : targetThread.title;

      if (promptOverride === undefined) {
        sideChatUndoRegistry.delete(sideChatUndoKey(mainId, resolvedThreadId));
      }
      set((current) =>
        withPanels(current, mainId, (sp, rp) => {
          const nextThreads = sp.threads.map((t) =>
            t.id === resolvedThreadId
              ? {
                  ...t,
                  title: nextTitle,
                  draft: promptOverride !== undefined ? t.draft : "",
                  ...(promptOverride !== undefined
                    ? {}
                    : { quotes: [], attachments: [], sideChatHistory: null }),
                }
              : t,
          );
          const matchingRt = rp.tabs.find((rt) => rt.kind === "side_chat" && rt.threadId === resolvedThreadId);
          if (fromQueue) {
            return {
              sidePanel: { ...sp, threads: nextThreads },
              rightPanel: matchingRt
                ? {
                    ...rp,
                    tabs: rp.tabs.map((rt) =>
                      rt.id === matchingRt.id ? { ...rt, title: nextTitle } : rt,
                    ),
                  }
                : rp,
            };
          }
          const nextTabs = matchingRt
            ? rp.tabs.map((rt) =>
                rt.id === matchingRt.id ? { ...rt, title: nextTitle } : rt,
              )
            : [...rp.tabs, rightTabForThread({ ...targetThread, title: nextTitle })];
          const activeRtId = matchingRt ? matchingRt.id : nextTabs[nextTabs.length - 1].id;
          return {
            sidePanel: {
              ...sp,
              open: true,
              activeId: resolvedThreadId,
              threads: nextThreads,
            },
            rightPanel: {
              ...rp,
              open: true,
              fullscreenMainActive: false,
              activeId: activeRtId,
              tabs: nextTabs,
            },
          };
        }),
      );

      const btwTabId = sideChatProcessId(mainId, resolvedThreadId);
      const pendingSideRecycle = authRecycleInFlight.get(btwTabId);
      if (pendingSideRecycle) await pendingSideRecycle;
      let latestThread = get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
      if (latestThread?.live && latestThread.authStale) {
        set((current) =>
          withSideChatThread(current, mainId, resolvedThreadId, (t) => ({
            ...t,
            live: false,
            acpReady: false,
            authStale: false,
          })),
        );
        await stopProcessForAuthRecycle(btwTabId, mainTab.harness);
        latestThread = get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
      }
      if (latestThread?.live) {
        // Apply only to this process. A failed switch must not send on the previous model.
        dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "starting" });
        const current = () => get().sideChats[mainId]?.threads.find(t => t.id === resolvedThreadId);
        const sameProcess = () => current()?.live && current()?.startToken === latestThread.startToken;
        try {
          if (isAcp(mainTab.harness)) {
            const options = latestThread.chat.acp?.configOptions;
            const switching = selection.model !== findAcpConfigOption(options, "model")?.currentValue;
            for (const [id, value] of Object.entries(selection.config)) {
              if (!switching && options?.some(o => o.id === id && o.currentValue === value)) continue;
              await bridge.acpSetConfig(btwTabId, id, value);
              if (!sameProcess()) return;
            }
          } else if (claudeModel !== latestThread.appliedModel) {
            await bridge.setModel(btwTabId, claudeModel);
            if (!sameProcess()) return;
            set(s => withSideChatThread(s, mainId, resolvedThreadId, t => ({ ...t, appliedModel: claudeModel })));
          }
        } catch (error) {
          if (!sameProcess()) return;
          set((s) => buildStartupFailurePatch(s));
          dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "idle" });
          dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_notice", level: "error", text: msg("切换侧边模型失败：") + errorText(error) });
          return;
        }
      } else {
        const token = ++sideStartSeq;
        const currentThread = () => get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
        const stillStarting = () => currentThread()?.live === true && currentThread()?.startToken === token;
        dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "starting" });
        set((current) =>
          withSideChatThread(current, mainId, resolvedThreadId, (t) => ({
            ...t, live: true, appliedModel: claudeModel, startToken: token, acpReady: false,
            mode: t.mode ?? permission.claudeMode,
            acpConfig: t.acpConfig ?? (permission.value ? { [permission.configId]: permission.value } : {}),
            acpSkipPermissions: permission.turbo,
          })),
        );
        try {
          if (isAcp(mainTab.harness)) {
            const previousAttach = sideAttachInFlight.get(btwTabId);
            if (previousAttach) {
              await previousAttach.catch(() => undefined);
              if (!stillStarting()) return;
            }
            let forkId = latestThread?.acpSessionId;
            if (mainTab.harness !== "codex" && !forkId && mainTab.chat.sessionId) {
              forkId = await bridge.acpForkSession(mainTab.harness, nativeSessionId(mainTab.harness, mainTab.chat.sessionId), mainTab.cwd);
              rememberSideSession(forkId, mainTab.harness);
              if (!stillStarting()) {
                await deleteSideSession(mainTab.harness, forkId);
                return;
              }
              set((current) => withSideChatThread(current, mainId, resolvedThreadId, (t) => ({ ...t, acpSessionId: forkId })));
            }
            if (!stillStarting()) return;
            const attach = (async () => {
              await bridge.acpStart({
                tabId: btwTabId, harness: mainTab.harness, cwd: mainTab.cwd,
                resumeSessionId: (mainTab.harness === "codex" ? mainTab.chat.sessionId : forkId) ?? null, resumeWithoutReplay: Boolean(forkId),
                initialConfig: selection.initial,
                ...(permission.turbo ? { dangerouslySkipPermissions: true } : {}),
              });
              if (!stillStarting()) {
                if (!currentThread() && sideStopFailed.has(btwTabId)) throw new Error(msg("会话仍在退出，请稍后再删"));
                if (!await stopSideProcessAndWait(btwTabId)) throw new Error(msg("会话仍在退出，请稍后再删"));
                if (!currentThread() && forkId) await deleteSideSession(mainTab.harness, forkId);
              }
            })();
            sideAttachInFlight.set(btwTabId, attach);
            try { await attach; } finally {
              if (sideAttachInFlight.get(btwTabId) === attach) sideAttachInFlight.delete(btwTabId);
            }
            if (!stillStarting()) return;
          } else {
            const initGate = registerSideInitWaiter(btwTabId, token);
            await bridge.startSession({
              tabId: btwTabId,
              cwd: mainTab.cwd,
              model: claudeModel,
              effort: selection.effort ?? null,
              pinEffort: Boolean(selection.effort),
              fastMode: selection.supportsFast ? selection.fastActive : null,
              mode: permission.claudeMode,
              resumeSessionId: mainTab.chat.sessionId ?? null,
              forkSession: Boolean(mainTab.chat.sessionId),
              noSessionPersistence: true,
              disableSlashCommands: true,
              forwardSubagentText: false,
              promptSuggestions: false,
            });
            if (!stillStarting()) {
              settleSideInitWaiter(btwTabId, "cancelled", token);
              return;
            }
            // Wait for Claude CLI's initialize handshake response before sending the first user message
            // so stdin prompt bytes do not race with initialize / --fork-session startup.
            const initOutcome = currentThread()?.chat.init ? "ready" : await initGate;
            if (!stillStarting() || initOutcome === "cancelled") {
              settleSideInitWaiter(btwTabId, "cancelled", token);
              return;
            }
            if (initOutcome === "exited") {
              set((current) =>
                buildStartupFailurePatch(current, { live: false, startToken: undefined }),
              );
              return;
            }
          }
        } catch (error) {
          settleSideInitWaiter(btwTabId, "cancelled", token);
          if (!currentThread() || !stillStarting()) return;
          set((current) =>
            buildStartupFailurePatch(current, { live: false, startToken: undefined }),
          );
          dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "idle" });
          dispatchSideChatLocal(mainId, resolvedThreadId, {
            kind: "local_notice",
            level: "error",
            text: isAcp(mainTab.harness) ? msg("无法开启侧边聊天：{error}", { error: errorText(error) }) : startFailureText(error),
          });
          return;
        }
      }

      let optimisticUserId: string | undefined;
      set((current) => withSideChatThread(current, mainId, resolvedThreadId, (thread) => {
        const chat = reduceChat(
          thread.chat,
          {
            kind: "local_user",
            text: displayText,
            images: localImages,
            ...(itemAttachments && itemAttachments.length > 0 ? { attachments: itemAttachments } : {}),
            ...(itemSegments && itemSegments.length > 0 ? { segments: itemSegments } : {}),
            timestamp: Date.now(),
          },
          Date.now(),
        );
        const last = chat.items[chat.items.length - 1];
        if (last?.kind === "user") optimisticUserId = last.id;
        const waiting = isAcp(mainTab.harness) && !thread.acpReady;
        return { ...thread, acpWaitingPrompt: waiting, chat: waiting ? { ...chat, status: "starting" } : chat };
      }));
      try {
        if (isAcp(mainTab.harness)) await bridge.acpPrompt(btwTabId, prompt, payloadImages);
        else await bridge.sendUserMessage(btwTabId, prompt, payloadImages);
      } catch (error) {
        if (!get().sideChats[mainId]?.threads.some((thread) => thread.id === resolvedThreadId && thread.live)) return;
        const uncertain = uncertainDelivery(error);
        set((current) => buildStartupFailurePatch(current,
          uncertain && fromQueue ? { queueHold: "uncertain" } : {}, fromQueue ? optimisticUserId : undefined));
        dispatchSideChatLocal(mainId, resolvedThreadId, {
          kind: "local_notice",
          level: "error",
          text: uncertain ? msg("发送结果未确认，请检查会话后再决定是否重发。{error}", { error: errorText(error) })
            : fromQueue ? msg("排队消息未发出：{error}", { error: errorText(error) })
            : msg("消息未发出：{error}", { error: errorText(error) }),
        });
        dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "idle" });
      }
    },

    updateSideChatQueuedPrompt: (index, text, tabId, threadId, attachments, expectedQueueId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const current = panel.threads.find((t) => t.id === targetId);
      if (!current) return;
      const currentQueue = current.queuedPrompts ?? [];
      const targetIndex = resolveQueuedItemIndex(
        currentQueue.length,
        current.queuedIds,
        index,
        expectedQueueId,
      );
      if (targetIndex < 0) return;
      const existingAttachments = resolveSideQueuedItemAttachments(current, targetIndex);
      const nextAttachments =
        attachments !== undefined ? normalizeAttachments([], attachments) : existingAttachments;
      const nextImages =
        attachments !== undefined
          ? attachmentsToUserImages(nextAttachments)
          : (current.queuedImages?.[targetIndex] ?? attachmentsToUserImages(nextAttachments));
      const allowEmpty = nextImages.length > 0 || nextAttachments.length > 0;
      set((state) =>
        withSideChatThread(state, mainId, targetId, (thread) => {
          const prevQueue = thread.queuedPrompts ?? [];
          const resolvedIndex = resolveQueuedItemIndex(
            prevQueue.length,
            thread.queuedIds,
            targetIndex,
            expectedQueueId,
          );
          if (resolvedIndex < 0) return thread;
          const nextQueue = editQueuedPrompt(prevQueue, resolvedIndex, text, allowEmpty);
          if (nextQueue.length < prevQueue.length || attachments === undefined) {
            return { ...thread, queuedPrompts: nextQueue };
          }
          const shouldTrackImages = nextImages.length > 0 || Boolean(thread.queuedImages);
          const nextQueuedImages = shouldTrackImages
            ? (thread.queuedImages ?? prevQueue.map(() => [])).slice()
            : undefined;
          if (nextQueuedImages) nextQueuedImages[resolvedIndex] = nextImages;

          const shouldTrackAttachments =
            nextAttachments.length > 0 || Boolean(thread.queuedAttachments);
          const nextQueuedAttachments = shouldTrackAttachments
            ? (
                thread.queuedAttachments ??
                prevQueue.map((_, i) => resolveSideQueuedItemAttachments(thread, i))
              ).slice()
            : undefined;
          if (nextQueuedAttachments) nextQueuedAttachments[resolvedIndex] = nextAttachments;

          return {
            ...thread,
            queuedPrompts: nextQueue,
            ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
            ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
          };
        }, targetIndex),
      );
    },

    removeSideChatQueuedPrompt: (index, tabId, threadId, expectedQueueId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const current = panel.threads.find((t) => t.id === targetId);
      if (!current) return;
      const currentQueue = current.queuedPrompts ?? [];
      const targetIndex = resolveQueuedItemIndex(
        currentQueue.length,
        current.queuedIds,
        index,
        expectedQueueId,
      );
      if (targetIndex < 0) return;
      set((state) =>
        withSideChatThread(state, mainId, targetId, (thread) => {
          const prevQueue = thread.queuedPrompts ?? [];
          const resolved = resolveQueuedItemIndex(
            prevQueue.length,
            thread.queuedIds,
            targetIndex,
            expectedQueueId,
          );
          if (resolved < 0) return thread;
          return {
            ...thread,
            ...(resolved === 0 && thread.queueHold === "uncertain" ? { queueHold: undefined } : {}),
            queuedPrompts: removeQueuedPromptAt(prevQueue, resolved),
          };
        }, targetIndex),
      );
      offerQueueUndo(get().tabs[mainId], targetIndex, current);
    },

    clearSideChatQueuedPrompts: (tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const current = panel.threads.find(t => t.id === targetId);
      if (!current) return;
      set((state) =>
        withSideChatThread(state, mainId, targetId, (thread) => ({
          ...thread,
          queuedPrompts: [],
          queuedIds: undefined,
          queuedImages: undefined,
          queuedAttachments: undefined,
        })),
      );
      offerQueueUndo(get().tabs[mainId], undefined, current);
    },

    steerSideChatPrompt: async (text, tabId, threadId, images, attachments) => {
      flushEvents();
      const mainId = tabId ?? get().activeTabId;
      const trimmed = text.trim();
      if (!mainId) return;
      const mainTab = get().tabs[mainId];
      const panel = get().sideChats[mainId];
      if (!mainTab || !panel) return;
      const resolvedThreadId = threadId ?? panel.activeId;
      const thread = panel.threads.find((t) => t.id === resolvedThreadId);
      if (!thread || thread.chat.harness !== mainTab.harness) return;
      const serialized = serializeQueuedPrompt(trimmed, attachments, images, mainTab.cwd);
      const imgs = serialized.localImages;
      const resolvedAttachments = serialized.attachments;
      if (!serialized.text && serialized.images.length === 0) return;
      if (!canLaunchTab(get(), mainTab)) return;
      if (rejectsSideChatImages(mainTab, thread) && serialized.images.length > 0) {
        get().showToast(msg("此运行环境不支持图片"), "warn");
        return;
      }
      if (
        !hasCapability(mainTab.harness, "chat.files") &&
        resolvedAttachments.some((att) => att.kind !== "image")
      ) {
        get().showToast(msg("此运行环境不支持文件引用"), "warn");
        return;
      }

      const isBusy =
        thread.chat.status === "running" ||
        thread.chat.status === "starting" ||
        thread.chat.pending.length > 0 ||
        (thread.injectedPrompts?.length ?? 0) > 0;
      if (!isBusy) {
        await sendQueuedSideChatPrompt(mainId, resolvedThreadId, trimmed, true, imgs, resolvedAttachments);
        return;
      }

      const requeue = (uncertain = false) => {
        set((state) =>
          withSideChatThread(state, mainId, resolvedThreadId, (t) => {
            const prevQueue = t.queuedPrompts ?? [];
            const nextQueuedImages =
              imgs.length > 0 || t.queuedImages
                ? [imgs, ...(t.queuedImages ?? prevQueue.map(() => []))]
                : undefined;
            const nextQueuedAttachments =
              resolvedAttachments.length > 0 || t.queuedAttachments
                ? [
                    resolvedAttachments,
                    ...(t.queuedAttachments ??
                      prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                  ]
                : undefined;
            return {
              ...t,
              queueHold: uncertain ? "uncertain" : t.queueHold,
              queuedPrompts: [trimmed, ...prevQueue],
              ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
              ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
            };
          }, 0),
        );
      };

      if (!thread.live || thread.switchingPermission) {
        requeue();
        return;
      }

      const btwTabId = sideChatProcessId(mainId, resolvedThreadId);
      if (isAcp(mainTab.harness)) {
        if (
          !hasCapability(mainTab.harness, "chat.steer") ||
          thread.chat.status !== "running" ||
          !thread.acpReady ||
          thread.chat.pending.length > 0 ||
          thread.chat.interruptRequested ||
          /^\/(?:btw|usage|rewind|fork|compact)(?:\s|$)/i.test(trimmed)
        ) {
          requeue();
          get().showToast(msg("当前无法插入，消息仍在队列中"), "info");
          return;
        }

        const now = Date.now();
        const seq = thread.chat.seq + 1;
        const id = `i${seq}`;
        const message: Item = {
          kind: "user",
          id,
          text: serialized.displayText,
          images: imgs,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          timestamp: now,
          inlineReply: true,
        };
        set((state) =>
          withSideChatThread(state, mainId, resolvedThreadId, (t) => ({
            ...t,
            chat: { ...t.chat, seq, items: [...t.chat.items, message] },
          })),
        );
        try {
          await bridge.acpSteer(btwTabId, serialized.text, serialized.images);
        } catch (error) {
          set((state) =>
            withSideChatThread(state, mainId, resolvedThreadId, (t) => ({
              ...t,
              chat: { ...t.chat, items: t.chat.items.filter((item) => item !== message) },
            })),
          );
          requeue(uncertainDelivery(error));
          get().showToast(msg("无法插入消息，已放回队列：{error}", { error: errorText(error) }), "warn");
        }
        return;
      }

      const injectionId = nextQueuedPromptId();
      set((state) =>
        withSideChatThread(state, mainId, resolvedThreadId, (t) => {
          const prevInjected = t.injectedPrompts ?? [];
          return {
            ...t,
            injectedPrompts: [...prevInjected, trimmed],
            injectedIds: [...ensureAlignedQueueIds(prevInjected, t.injectedIds), injectionId],
            ...(imgs.length > 0 || t.injectedImages
              ? { injectedImages: [...(t.injectedImages ?? prevInjected.map(() => [])), imgs] }
              : {}),
            ...(resolvedAttachments.length > 0 || t.injectedAttachments
              ? {
                  injectedAttachments: [
                    ...(t.injectedAttachments ??
                      prevInjected.map((_, i) => imagesToAttachments(t.injectedImages?.[i] ?? []))),
                    resolvedAttachments,
                  ],
                }
              : {}),
          };
        }),
      );
      try {
        await bridge.sendUserMessage(btwTabId, serialized.text, serialized.images);
        get().showToast(msg("已发送至 Claude，将在当前步骤完成后生效"), "info");
      } catch (error) {
        flushEvents();
        const pending = get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
        if (!pending?.injectedIds?.includes(injectionId)) return;
        set((state) =>
          withSideChatThread(state, mainId, resolvedThreadId, (t) => {
            const remaining = withdrawInjection(t, injectionId);
            if (!remaining) return t;
            const prevQueue = t.queuedPrompts ?? [];
            const nextQueuedImages =
              imgs.length > 0 || t.queuedImages
                ? [imgs, ...(t.queuedImages ?? prevQueue.map(() => []))]
                : undefined;
            const nextQueuedAttachments =
              resolvedAttachments.length > 0 || t.queuedAttachments
                ? [
                    resolvedAttachments,
                    ...(t.queuedAttachments ??
                      prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
                  ]
                : undefined;
            return {
              ...t,
              ...remaining,
              queueHold: uncertainDelivery(error) ? "uncertain" : t.queueHold,
              queuedPrompts: [trimmed, ...prevQueue],
              ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
              ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
            };
          }, 0),
        );
        get().showToast(msg("无法发送消息：{error}", { error: errorText(error) }), "error");
      }
    },

    sendSideChatQueuedNow: async (index, tabId, threadId, expectedQueueId) => {
      flushEvents();
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const mainTab = get().tabs[mainId];
      const panel = get().sideChats[mainId];
      if (!mainTab || !panel || !canLaunchTab(get(), mainTab)) return;
      const resolvedThreadId = threadId ?? panel.activeId;
      const thread = panel.threads.find((t) => t.id === resolvedThreadId);
      if (!thread || thread.switchingPermission || thread.chat.harness !== mainTab.harness) return;
      const prevQueue = thread.queuedPrompts ?? [];
      const currentIndex = resolveQueuedItemIndex(
        prevQueue.length,
        thread.queuedIds,
        index,
        expectedQueueId,
      );
      if (currentIndex < 0 || isEditingQueuedItem(sideChatProcessId(mainId, resolvedThreadId), thread.queuedIds, currentIndex)) return;

      const taken = takeQueuedPromptAt(prevQueue, currentIndex);
      if (!taken) return;
      const images = thread.queuedImages?.[currentIndex];
      const attachments = resolveSideQueuedItemAttachments(thread, currentIndex);
      if (missingQueueImage(attachments)) {
        return get().showToast(msg("无法读取队列图片，请重新添加后再发送"), "warn");
      }
      const hasImages = Boolean(
        images?.length || attachments.some((att) => att.kind === "image" && Boolean(att.mediaType && att.data)),
      );
      if (rejectsSideChatImages(mainTab, thread) && hasImages) {
        get().showToast(msg("此运行环境不支持图片，消息仍在队列中"), "warn");
        return;
      }
      if (!hasCapability(mainTab.harness, "chat.files") && attachments.some((att) => att.kind !== "image")) {
        get().showToast(msg("此运行环境不支持文件引用，消息仍在队列中"), "warn");
        return;
      }
      set((state) =>
        withSideChatThread(state, mainId, resolvedThreadId, (t) => ({
          ...t,
          queueHold: currentIndex === 0 ? undefined : t.queueHold,
          queuedPrompts: removeQueuedPromptAt(t.queuedPrompts ?? [], currentIndex),
        }), currentIndex),
      );
      await get().steerSideChatPrompt(taken.prompt, mainId, resolvedThreadId, images, attachments);
    },

    stopSideChat: async (tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const thread = panel.threads.find((t) => t.id === targetId);
      if (!thread) return;
      const hadInjected = Boolean(thread.injectedPrompts?.length);
      if (!thread.live) {
        if (hadInjected) {
          set((state) =>
            withSideChatThread(state, mainId, thread.id, (t) => ({
              ...t,
              injectedPrompts: [],
              injectedIds: undefined,
              injectedImages: undefined,
              injectedAttachments: undefined,
            })),
          );
        }
        return;
      }
      const btwTabId = sideChatProcessId(mainId, thread.id);
      const harness = get().tabs[mainId]?.harness ?? "claude";
      if ((thread.chat.status === "running" || hadInjected) && (!isAcp(harness) || thread.acpReady)) {
        if (hadInjected && thread.chat.status === "idle" && thread.chat.pending.length === 0) {
          set((state) =>
            withSideChatThread(state, mainId, thread.id, (t) => ({
              ...t,
              injectedPrompts: [],
              injectedIds: undefined,
              injectedImages: undefined,
              injectedAttachments: undefined,
            })),
          );
        }
        dispatchSideChatLocal(mainId, thread.id, { kind: "local_interrupt", active: true });
        try {
          if (isAcp(harness)) await bridge.acpCancel(btwTabId);
          else await bridge.interrupt(btwTabId);
        } catch (error) {
          if ((error as { code?: string })?.code === "not_running") {
            set((state) =>
              withSideChatThread(state, mainId, thread.id, (t) => ({
                ...restoreSideInjectedFields(t),
                live: false,
                startToken: undefined,
                acpReady: false,
                acpWaitingPrompt: false,
                switchingPermission: false,
                chat: reduceChat(t.chat, { kind: "local_cancel" }, Date.now()),
              })),
            );
            return;
          }
          dispatchSideChatLocal(mainId, thread.id, { kind: "local_interrupt", active: false });
          dispatchSideChatLocal(mainId, thread.id, {
            kind: "local_notice",
            level: "error",
            text: msg("无法中断：{error}", { error: errorText(error) }),
          });
        }
        return;
      }
      dispatchSideChatLocal(mainId, thread.id, { kind: "local_status", status: "exited" });
      settleSideInitWaiter(btwTabId, "cancelled");
      set((state) =>
        withSideChatThread(state, mainId, thread.id, (t) => ({
          ...restoreSideInjectedFields(t),
          live: false,
          startToken: undefined,
          acpReady: false,
          acpWaitingPrompt: false,
          switchingPermission: false,
        })),
      );
      try {
        if (isAcp(harness)) await stopSideProcessAndWait(btwTabId);
        else await bridge.stopSession(btwTabId);
      } catch {
        // ignore
      }
    },

    clearSideChat: (tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const idx = panel.threads.findIndex((t) => t.id === targetId);
      if (idx < 0) return;
      const target = panel.threads[idx];
      const cwd = get().tabs[mainId]?.cwd;
      const resetTitle = defaultSideChatTitle(idx + 1);
      if (target.live || target.acpSessionId) void closeSideProcess(mainId, target, get().tabs[mainId]?.harness ?? "claude");
      set((state) =>
        withPanels(state, mainId, (sp, rp) => ({
          sidePanel: {
            ...sp,
            threads: sp.threads.map((t) =>
              t.id === target.id
                ? {
                    ...t,
                    title: resetTitle,
                    live: false,
                    acpSessionId: undefined,
                    startToken: undefined,
                    deniedToolIds: undefined,
                    acpReady: false,
                    acpWaitingPrompt: false,
                    switchingPermission: false,
                    acpSkipPermissions: false,
                    draft: "",
                    quotes: [],
                    attachments: [],
                    queuedPrompts: [],
                    queuedIds: undefined,
                    queuedImages: undefined,
                    queuedAttachments: undefined,
                    injectedPrompts: [],
                    injectedIds: undefined,
                    injectedImages: undefined,
                    injectedAttachments: undefined,
                    chat: createChatState({ cwd, harness: get().tabs[mainId]?.harness ?? "claude" }),
                  }
                : t,
            ),
          },
          rightPanel: {
            ...rp,
            tabs: rp.tabs.map((rt) =>
              rt.kind === "side_chat" && rt.threadId === target.id ? { ...rt, title: resetTitle } : rt,
            ),
          },
        })),
      );
    },

    toggleRightPanel: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          if (rightPanel.open) {
            return {
              sidePanel: { ...sidePanel, open: false, fullscreen: false },
              rightPanel: {
                ...rightPanel,
                open: false,
                fullscreen: false,
                fullscreenMainActive: false,
              },
            };
          }
          const ready = ensureRightPanelHasTab(sidePanel, rightPanel);
          return {
            sidePanel: { ...ready.sidePanel, open: true },
            rightPanel: { ...ready.rightPanel, open: true },
          };
        }),
      );
    },

    openRightLauncher: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const existingLauncher = rightPanel.tabs.find((t) => t.kind === "launcher");
          if (existingLauncher) {
            return {
              sidePanel: { ...sidePanel, open: true },
              rightPanel: {
                ...rightPanel,
                open: true,
                fullscreenMainActive: false,
                activeId: existingLauncher.id,
              },
            };
          }
          const launcherTab: RightWorkbenchTab = {
            id: newRightTabId("launch"),
            kind: "launcher",
            title: "新建标签",
          };
          return {
            sidePanel: { ...sidePanel, open: true },
            rightPanel: {
              ...rightPanel,
              open: true,
              fullscreenMainActive: false,
              activeId: launcherTab.id,
              tabs: [...rightPanel.tabs, launcherTab],
            },
          };
        }),
      );
    },

    chooseLauncherEntry: (kind, tabId, launcherTabId) => {
      const mainId = tabId ?? get().activeTabId;
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      if (!mainId || !mainTab) return;
      if (kind === "side_chat" && !hasCapability(mainTab.harness, "chat.side")) return;
      const allowSubagents =
        hasCapability(mainTab.harness, "chat.subagents") ||
        Object.keys(mainTab.chat.subagents ?? {}).length > 0;
      if (kind === "subagents" && !allowSubagents) return;

      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel, cwd) => {
          const targetLauncher =
            (launcherTabId ? rightPanel.tabs.find((t) => t.id === launcherTabId) : undefined) ??
            rightPanel.tabs.find((t) => t.id === rightPanel.activeId && t.kind === "launcher") ??
            rightPanel.tabs.find((t) => t.kind === "launcher");

          if (kind === "review") {
            const opened = openWorkbenchTab(sidePanel, rightPanel, "review", targetLauncher);
            return {
              ...opened,
              rightPanel: {
                ...opened.rightPanel,
                reviewRevealRequest: {
                  source: "launcher",
                  scopeHint: "all",
                  seq: ++reviewRevealSeq,
                },
              },
            };
          }
          if (kind === "files" || kind === "terminal") {
            return openWorkbenchTab(sidePanel, rightPanel, kind, targetLauncher, kind === "files");
          }
          if (kind === "subagents") {
            return openWorkbenchTab(sidePanel, rightPanel, "subagents", targetLauncher, true);
          }

          const thread = makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), mainTab.harness, inheritSideChatPermissions(state, mainTab));
          const sideTab = rightTabForThread(thread);
          const nextTabs = targetLauncher
            ? rightPanel.tabs.map((t) => (t.id === targetLauncher.id ? sideTab : t))
            : [...rightPanel.tabs, sideTab];
          return {
            sidePanel: {
              ...sidePanel,
              open: true,
              activeId: thread.id,
              threads: [...sidePanel.threads, thread],
            },
            rightPanel: {
              ...rightPanel,
              open: true,
              fullscreenMainActive: false,
              activeId: sideTab.id,
              tabs: nextTabs,
            },
          };
        }),
      );
      if (kind === "subagents") {
        void get().syncTabSubagents(mainId);
      }
    },

    openShellTask: (tabId, taskId, threadId) => {
      if (!get().tabs[tabId]) return;
      set((state) =>
        withPanels(state, tabId, (sidePanel, rightPanel) => {
          const opened = openWorkbenchTab(sidePanel, rightPanel, "tasks");
          return {
            ...opened,
            rightPanel: {
              ...opened.rightPanel,
              tabs: opened.rightPanel.tabs.map((rt) =>
                rt.kind === "tasks" ? { ...rt, shellTask: { id: taskId, threadId } } : rt,
              ),
            },
          };
        }),
      );
    },

    stopShellTask: async (tabId, taskId, threadId) => {
      if (!bridge.shellTask) return;
      try {
        await bridge.shellTask(threadId ? sideChatProcessId(tabId, threadId) : tabId, taskId, true);
      } catch (error) {
        get().showToast((error as Error)?.message || msg("无法停止后台命令"), "error");
        return;
      }
      const settle = (chat: ChatState): ChatState => {
        const task = chat.shellTasks.find((entry) => entry.id === taskId);
        return task ? {
          ...setDirectToolStatus(chat, task.toolUseId, "interrupted", Date.now()),
          shellTasks: removeShellTask(chat.shellTasks, taskId),
          finishedShellTasks: recordFinishedTask(chat.finishedShellTasks, { ...task, outcome: "stopped", endedAt: Date.now() }),
        } : chat;
      };
      set((state) => threadId
        ? withSideChatThread(state, tabId, threadId, (thread) => ({ ...thread, chat: settle(thread.chat) }))
        : withTab(state, tabId, (tab) => ({ ...tab, chat: settle(tab.chat) })));
    },

    openSubagentsTab: (tabId, subagentId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const opened = openWorkbenchTab(sidePanel, rightPanel, "subagents");
          if (subagentId === undefined) return opened;
          return {
            ...opened,
            rightPanel: {
              ...opened.rightPanel,
              tabs: opened.rightPanel.tabs.map((rt) =>
                rt.id === opened.rightPanel.activeId && rt.kind === "subagents"
                  ? { ...rt, subagentId }
                  : rt,
              ),
            },
          };
        }),
      );
      void get().syncTabSubagents(mainId);
    },

    selectSubagentInWorkbench: (tabId, subagentId) => {
      if (!get().tabs[tabId]) return;
      set((state) =>
        withPanels(state, tabId, (sidePanel, rightPanel) => ({
          sidePanel,
          rightPanel: {
            ...rightPanel,
            tabs: rightPanel.tabs.map((rt) =>
              rt.kind === "subagents" ? { ...rt, subagentId } : rt,
            ),
          },
        })),
      );
    },

    syncTabSubagents: async (tabId) => {
      const pending = subagentSyncInFlight.get(tabId);
      if (pending) {
        subagentSyncPendingResync.add(tabId);
        return pending;
      }
      const task = (async () => {
        const tab = get().tabs[tabId];
        const requestedSessionId = tab?.chat.sessionId;
        if (!requestedSessionId || !bridge.listSubagents) return;
        if (!hasCapability(tab.harness, "chat.subagents")) return;
        try {
          const nativeId = nativeSessionId(tab.harness, requestedSessionId);
          const [summaries, external] = await Promise.all([
            bridge.listSubagents(tab.harness, nativeId, tab.cwd, tabId).catch(() => []),
            (tab.harness === "claude" || tab.harness === "codex") && bridge.antigravitySubagentHistory
              ? bridge.antigravitySubagentHistory(tab.harness, nativeId).catch(() => []) : [],
          ]);
          if (!summaries.length && !external.length) return;
          set((state) =>
            withTab(state, tabId, (current) => {
              if (current.chat.sessionId !== requestedSessionId) return current;
              const nextChat = restoreExternal(
                reduceChat(current.chat, { kind: "local_subagents_sync", summaries }, Date.now()),
                external,
              );
              return nextChat === current.chat ? current : { ...current, chat: nextChat };
            }),
          );
        } catch {
          // Background discovery should not surface errors into chat.
        }
      })().finally(() => {
        if (subagentSyncInFlight.get(tabId) === task) {
          subagentSyncInFlight.delete(tabId);
        }
        if (subagentSyncPendingResync.delete(tabId) && get().tabs[tabId]?.chat.sessionId) {
          void get().syncTabSubagents(tabId);
        }
      });
      subagentSyncInFlight.set(tabId, task);
      return task;
    },

    openReviewTab: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const opened = openWorkbenchTab(sidePanel, rightPanel, "review");
          return {
            ...opened,
            rightPanel: {
              ...opened.rightPanel,
              reviewRevealRequest: {
                source: "header",
                seq: ++reviewRevealSeq,
              },
            },
          };
        }),
      );
    },

    openReviewInWorkbench: (opts) => {
      const mainId = opts?.tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      const filePath = opts?.filePath?.trim() || undefined;
      const turnKey = opts?.turnKey?.trim() || undefined;
      const editGroupId = opts?.editGroupId;
      const source = opts?.source ?? (turnKey ? "turn" : undefined);
      const scopeHint =
        opts?.scopeHint ??
        (turnKey ? "turn" : source === "launcher" ? "all" : undefined);
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const opened = openWorkbenchTab(sidePanel, rightPanel, "review");
          return {
            ...opened,
            rightPanel: {
              ...opened.rightPanel,
              ...(filePath || turnKey || editGroupId || source || scopeHint
                ? {
                    reviewRevealRequest: {
                      ...(filePath ? { filePath } : {}),
                      ...(turnKey ? { turnKey } : {}),
                      ...(editGroupId ? { editGroupId } : {}),
                      ...(source ? { source } : {}),
                      ...(scopeHint ? { scopeHint } : {}),
                      seq: ++reviewRevealSeq,
                    },
                  }
                : {}),
            },
          };
        }),
      );
    },

    clearChatScrollRequest: (seq) => {
      set((state) => {
        if (!state.chatScrollRequest) return {};
        if (seq !== undefined && state.chatScrollRequest.seq !== seq) return {};
        return { chatScrollRequest: null };
      });
    },

    jumpToChatTurn: async ({ sessionKey, turnIndex, userItemId, tabId }) => {
      let state = get();
      let targetTab =
        (tabId ? state.tabs[tabId] : undefined) ??
        Object.values(state.tabs).find(
          (tab) => tab.chat.sessionId === sessionKey || tab.id === sessionKey,
        );

      if (!targetTab) {
        const summary = state.sessions.find((session) => session.id === sessionKey);
        if (summary) {
          await get().openSession(summary);
          state = get();
          targetTab = Object.values(state.tabs).find(
            (tab) => tab.chat.sessionId === sessionKey || tab.id === sessionKey,
          );
        }
      }

      if (!targetTab) {
        get().showToast(msg("未找到对应的来源会话"), "warn");
        return false;
      }

      const resolvedTabId = targetTab.id;
      freezeManualProjectOrder([targetTab.cwd]);
      const seq = ++chatScrollSeq;

      set((current) => {
        const panel = current.rightPanels[resolvedTabId];
        const nextPanels =
          panel && panel.open
            ? withPanels(current, resolvedTabId, (sidePanel, rightPanel) => ({
                sidePanel,
                rightPanel: {
                  ...rightPanel,
                  fullscreenMainActive: true,
                },
              }))
            : {};

        return {
          tasksOpen:false,
          activeTabId: resolvedTabId,
          chatScrollRequest: {
            tabId: resolvedTabId,
            anchorItemId: userItemId ?? null,
            turnIndex,
            highlight: true,
            seq,
          },
          ...withTab(current, resolvedTabId, (tab) => ({ ...tab, lastActiveAt: Date.now(), unread: false })),
          ...nextPanels,
        };
      });

      return true;
    },

    openFilesTab: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) =>
          openWorkbenchTab(sidePanel, rightPanel, "files"),
        ),
      );
    },

    openFileInWorkbench: async (rawPath, opts) => {
      let stateSnap = get();
      let mainId = opts?.tabId ?? stateSnap.activeTabId;
      let mainTab = mainId ? stateSnap.tabs[mainId] : undefined;
      if (!mainTab) {
        const completed = Object.values(stateSnap.completedTasks).find(
          (c) => (mainId && c.tabId === mainId) || (opts?.sessionId && c.sessionId === opts.sessionId),
        );
        const sessionId = opts?.sessionId ?? completed?.sessionId;
        const cwd = opts?.cwd ?? completed?.cwd;
        const liveBySession = sessionId
          ? Object.values(stateSnap.tabs).find((t) => t.chat.sessionId === sessionId)
          : undefined;
        if (liveBySession) {
          mainId = liveBySession.id;
          mainTab = liveBySession;
        } else if (sessionId) {
          const summary = stateSnap.sessions.find((s) => s.id === sessionId);
          if (summary) {
            await get().openSession(summary);
            stateSnap = get();
            const opened = Object.values(stateSnap.tabs).find((t) => t.chat.sessionId === sessionId);
            if (opened) {
              mainId = opened.id;
              mainTab = opened;
            }
          }
        }
        if (!mainTab && cwd) {
          const existingByCwd = Object.values(stateSnap.tabs).find((t) => t.cwd === cwd);
          if (existingByCwd) {
            mainId = existingByCwd.id;
            mainTab = existingByCwd;
          } else {
            get().newChat(cwd);
            stateSnap = get();
            mainId = stateSnap.activeTabId;
            mainTab = mainId ? stateSnap.tabs[mainId] : undefined;
          }
        }
      }
      if (!mainId || !mainTab || !mainTab.cwd) {
        get().showToast(msg("当前会话未关联工作区目录"), "warn");
        return false;
      }
      const resolvedId = mainId;
      const initialCwd = mainTab.cwd;

      let relPath: string | null = null;
      let line = opts?.line;
      let endLine = opts?.endLine;
      let preloaded = opts?.preloaded;
      let blockedReason: string | undefined;

      if (opts?.knownRelative) {
        const normalized = rawPath.replaceAll("\\", "/");
        relPath =
          isExternalFilePath(normalized) || isVirtualDependencyPath(normalized)
            ? normalized
            : normalized.replace(/^\.\/+/, "").replace(/^\/+/, "");
      } else {
        const resolved = await resolveWorkspaceFileRef(
          bridge,
          mainTab.cwd,
          rawPath,
          opts?.line,
          opts?.endLine,
        );
        if (resolved) {
          relPath = resolved.relPath || null;
          line = resolved.line;
          endLine = resolved.endLine;
          preloaded = preloaded ?? resolved.preloaded;
          blockedReason = resolved.blockedReason;
        }
      }

      const current = get();
      if (current.tabs[resolvedId]?.cwd !== initialCwd) return false;
      if (
        opts?.rightTabId &&
        !current.rightPanels[resolvedId]?.tabs.some((t) => t.kind === "files" && t.id === opts.rightTabId)
      ) {
        return false;
      }

      if (!relPath) {
        get().showToast(
          blockedReason ?? msg("工作区中未找到文件：{rawPath}", { rawPath }),
          "warn",
        );
        return false;
      }

      const seq = ++fileRevealSeq;
      const request: FileRevealRequest = {
        path: relPath,
        ...(line !== undefined ? { line } : {}),
        ...(opts?.column !== undefined ? { column: opts.column } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(opts?.fromTree ? { fromTree: true } : {}),
        seq,
      };
      if (preloaded) stageFile(request, preloaded);

      set((state) => {
        let nextHistory = state.fileNavHistories[resolvedId] ?? { entries: [], index: -1 };
        const panelResult = withPanels(state, resolvedId, (sidePanel, rightPanel) => {
          const prevSource = captureFileViewerSnapshot(
            rightPanel,
            opts?.sourceLocation?.rightTabId ?? opts?.rightTabId,
          );
          const targetLauncher = opts?.launcherTabId
            ? rightPanel.tabs.find((t) => t.id === opts.launcherTabId && t.kind === "launcher")
            : undefined;
          const opened = openWorkbenchTab(sidePanel, rightPanel, "files", targetLauncher);
          const targetId = opened.rightPanel.activeId;

          if (!opts?.fromHistory) {
            if (prevSource) {
              if (nextHistory.index < 0) {
                nextHistory = pushFileNavLocation(nextHistory, prevSource);
              } else if (nextHistory.entries[nextHistory.index]?.path === prevSource.path) {
                nextHistory = updateCurrentFileNavLocation(nextHistory, {
                  rightTabId: prevSource.rightTabId,
                  ...(prevSource.scrollTop !== undefined ? { scrollTop: prevSource.scrollTop } : {}),
                  selectionStartLine: prevSource.selectionStartLine,
                  selectionEndLine: prevSource.selectionEndLine,
                  selectionText: prevSource.selectionText,
                  selectionStartOffset: prevSource.selectionStartOffset,
                  selectionEndOffset: prevSource.selectionEndOffset,
                  ...(prevSource.line !== undefined && nextHistory.entries[nextHistory.index]?.line === undefined
                    ? { line: prevSource.line }
                    : {}),
                  ...(prevSource.endLine !== undefined && nextHistory.entries[nextHistory.index]?.endLine === undefined
                    ? { endLine: prevSource.endLine }
                    : {}),
                });
              }
            }
            if (opts?.sourceLocation) {
              const mergedSource: FileNavLocation = {
                ...(prevSource && prevSource.path === opts.sourceLocation.path ? prevSource : {}),
                ...opts.sourceLocation,
              };
              nextHistory = pushFileNavLocation(nextHistory, mergedSource);
            }
            nextHistory = pushFileNavLocation(nextHistory, {
              rightTabId: targetId,
              path: relPath,
              ...(line !== undefined ? { line } : {}),
              ...(opts?.column !== undefined ? { column: opts.column } : {}),
              ...(endLine !== undefined ? { endLine } : {}),
            });
          }

          return {
            sidePanel: opened.sidePanel,
            rightPanel: {
              ...opened.rightPanel,
              tabs: opened.rightPanel.tabs.map((rt) =>
                rt.id === targetId ? revealInFiles(rt, request, opts?.attachmentPreview && !opts.newTab) : rt,
              ),
            },
          };
        });
        return {
          ...panelResult,
          fileNavHistories: {
            ...state.fileNavHistories,
            [resolvedId]: nextHistory,
          },
          ...(state.tasksOpen
            ? {
                tasksOpen: false,
                activeTabId: resolvedId,
                ...withTab(state, resolvedId, (t) => ({ ...t, unread: false })),
              }
            : {}),
        };
      });
      return true;
    },

    recordFileNavJump: (tabId, from, to) => {
      set((state) => {
        if (!state.tabs[tabId]) return {};
        const prevSource = captureFileViewerSnapshot(state.rightPanels[tabId], from.rightTabId);
        let nextHistory = state.fileNavHistories[tabId] ?? { entries: [], index: -1 };
        const mergedFrom: FileNavLocation = {
          ...(prevSource && prevSource.path === from.path ? prevSource : {}),
          ...from,
        };
        nextHistory = pushFileNavLocation(nextHistory, mergedFrom);
        nextHistory = pushFileNavLocation(nextHistory, to);
        return {
          fileNavHistories: { ...state.fileNavHistories, [tabId]: nextHistory },
        };
      });
    },

    navigateFileHistory: (delta, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return false;
      const initialHistory = get().fileNavHistories[mainId];
      if (!initialHistory || initialHistory.index < 0) return false;

      let updatedHistory = initialHistory;
      const liveSnapshot = captureFileViewerSnapshot(get().rightPanels[mainId]);
      if (
        liveSnapshot &&
        updatedHistory.entries[updatedHistory.index]?.path === liveSnapshot.path
      ) {
        updatedHistory = updateCurrentFileNavLocation(updatedHistory, {
          rightTabId: liveSnapshot.rightTabId,
          ...(liveSnapshot.scrollTop !== undefined ? { scrollTop: liveSnapshot.scrollTop } : {}),
          selectionStartLine: liveSnapshot.selectionStartLine,
          selectionEndLine: liveSnapshot.selectionEndLine,
          selectionText: liveSnapshot.selectionText,
          selectionStartOffset: liveSnapshot.selectionStartOffset,
          selectionEndOffset: liveSnapshot.selectionEndOffset,
        });
      }

      const stepped = stepFileNavHistory(updatedHistory, delta);
      if (!stepped) return false;

      const target = stepped.target;
      const seq = ++fileRevealSeq;
      const request: FileRevealRequest = {
        path: target.path,
        ...(target.line !== undefined ? { line: target.line } : {}),
        ...(target.column !== undefined ? { column: target.column } : {}),
        ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
        fromHistory: true,
        ...(target.scrollTop !== undefined ? { restoreScrollTop: target.scrollTop } : {}),
        ...(target.selectionStartLine !== undefined
          ? { restoreSelectionStartLine: target.selectionStartLine }
          : {}),
        ...(target.selectionEndLine !== undefined
          ? { restoreSelectionEndLine: target.selectionEndLine }
          : {}),
        ...(target.selectionText !== undefined
          ? { restoreSelectionText: target.selectionText }
          : {}),
        ...(target.selectionStartOffset !== undefined
          ? { restoreSelectionStartOffset: target.selectionStartOffset }
          : {}),
        ...(target.selectionEndOffset !== undefined
          ? { restoreSelectionEndOffset: target.selectionEndOffset }
          : {}),
        seq,
      };

      set((state) => {
        let resolvedRightTabId: string | undefined;
        const panels = withPanels(state, mainId, (sidePanel, rightPanel) => {
          const opened = openWorkbenchTab(sidePanel, rightPanel, "files");
          resolvedRightTabId = opened.rightPanel.activeId;
          return {
            sidePanel: opened.sidePanel,
            rightPanel: {
              ...opened.rightPanel,
              open: true,
              fullscreenMainActive: false,
              tabs: opened.rightPanel.tabs.map((rt) =>
                rt.id === resolvedRightTabId ? revealInFiles(rt, request) : rt,
              ),
            },
          };
        });
        const finalHistory = resolvedRightTabId && resolvedRightTabId !== target.rightTabId
          ? updateCurrentFileNavLocation(stepped.history, { rightTabId: resolvedRightTabId })
          : stepped.history;
        return {
          ...panels,
          fileNavHistories: { ...state.fileNavHistories, [mainId]: finalHistory },
        };
      });
      return true;
    },

    moveRightTab: (tabId, id, overId) => {
      set((state) => {
        const panel = state.rightPanels[tabId];
        if (!panel) return {};
        const tabs = moveItem(
          panel.tabs,
          panel.tabs.findIndex((tab) => tab.id === id),
          panel.tabs.findIndex((tab) => tab.id === overId),
        );
        if (tabs === panel.tabs) return {};
        return { rightPanels: { ...state.rightPanels, [tabId]: { ...panel, tabs } } };
      });
    },

    selectFileTab: (tabId, path) => {
      set((state) => {
        const panel = state.rightPanels[tabId];
        if (!panel) return {};
        const filesTab = panel.tabs.find((rt) => rt.kind === "files");
        if (!filesTab || filesTab.fileRevealRequest?.path === path) return {};
        const prevSource = captureFileViewerSnapshot(panel, filesTab.id);
        const snapped = snapshotFiles(filesTab);
        const target = snapped.find((f) => f.path === path);
        if (!target) return {};
        let nextHistory = state.fileNavHistories[tabId] ?? { entries: [], index: -1 };
        if (prevSource) {
          if (nextHistory.index < 0) {
            nextHistory = pushFileNavLocation(nextHistory, prevSource);
          } else if (nextHistory.entries[nextHistory.index]?.path === prevSource.path) {
            nextHistory = updateCurrentFileNavLocation(nextHistory, {
              rightTabId: prevSource.rightTabId,
              ...(prevSource.scrollTop !== undefined ? { scrollTop: prevSource.scrollTop } : {}),
              selectionStartLine: prevSource.selectionStartLine,
              selectionEndLine: prevSource.selectionEndLine,
              selectionText: prevSource.selectionText,
              selectionStartOffset: prevSource.selectionStartOffset,
              selectionEndOffset: prevSource.selectionEndOffset,
            });
          }
        }
        nextHistory = pushFileNavLocation(nextHistory, {
          rightTabId: filesTab.id,
          path: target.path,
          ...(target.line !== undefined ? { line: target.line } : {}),
          ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
        });
        const nextReq = restoreFile(target, true);
        const tabs = panel.tabs.map((rt) =>
          rt.id === filesTab.id ? { ...rt, fileTabs: snapped, fileRevealRequest: nextReq } : rt,
        );
        return {
          rightPanels: { ...state.rightPanels, [tabId]: { ...panel, tabs } },
          fileNavHistories: { ...state.fileNavHistories, [tabId]: nextHistory },
        };
      });
    },

    moveFileTab: (tabId, path, overPath) => {
      set((state) => {
        const panel = state.rightPanels[tabId];
        if (!panel) return {};
        const tabs = panel.tabs.map((rt) => {
          if (!rt.fileTabs) return rt;
          const paths = rt.fileTabs.map((f) => f.path);
          return { ...rt, fileTabs: moveItem(rt.fileTabs, paths.indexOf(path), paths.indexOf(overPath)) };
        });
        return { rightPanels: { ...state.rightPanels, [tabId]: { ...panel, tabs } } };
      });
    },

    closeFileTab: (tabId, path) => {
      const panel = get().rightPanels[tabId];
      if (panel) {
        for (const rt of panel.tabs) {
          if (rt.kind !== "files") continue;
          if (!getDirtyPathsForRightTab(rt.id).includes(path)) continue;
          if (!confirmDiscardFileDrafts([path])) return;
          discardDraftsForRightTab(rt.id, [path]);
        }
      }
      set((state) => {
        const panel = state.rightPanels[tabId];
        if (!panel) return {};
        const tabs = panel.tabs.map((rt) => {
          if (!rt.fileTabs) return rt;
          const index = rt.fileTabs.findIndex((f) => f.path === path);
          if (index < 0) return rt;
          const fileTabs = rt.fileTabs.filter((f) => f.path !== path);
          if (rt.fileRevealRequest?.path !== path) return { ...rt, fileTabs };
          const next = fileTabs[Math.min(index, fileTabs.length - 1)];
          return { ...rt, fileTabs, fileRevealRequest: next ? restoreFile(next, true) : null };
        });
        return { rightPanels: { ...state.rightPanels, [tabId]: { ...panel, tabs } } };
      });
    },

    selectRightTab: (rightTabId, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const target = rightPanel.tabs.find((t) => t.id === rightTabId);
          if (!target) return { sidePanel, rightPanel };
          return {
            sidePanel:
              target.kind === "side_chat" && target.threadId
                ? { ...sidePanel, activeId: target.threadId }
                : sidePanel,
            rightPanel: {
              ...rightPanel,
              fullscreenMainActive: false,
              activeId: rightTabId,
            },
          };
        }),
      );
    },

    closeRightTab: (rightTabId, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      const current = ensurePanels(get(), mainId);
      const targetTab = current.rightPanel.tabs.find((t) => t.id === rightTabId);
      if (!targetTab) return;

      if (targetTab.kind === "review") {
        const drafts = tabDiffDrafts(mainId);
        if (!confirmDiscardFileDrafts(drafts.map(([, draft]) => draft.path))) return;
        for (const [key, draft] of drafts) discardDiffDraft(key, draft);
      }

      if (targetTab.kind === "files") {
        const dirtyPaths = getDirtyPathsForRightTab(rightTabId);
        if (dirtyPaths.length > 0) {
          if (!confirmDiscardFileDrafts(dirtyPaths)) return;
          discardDraftsForRightTab(rightTabId, dirtyPaths);
        }
        clearRightTabDraftTracking(rightTabId);
      }

      if (targetTab.kind === "side_chat" && targetTab.threadId) {
        const thread = current.sidePanel.threads.find((t) => t.id === targetTab.threadId);
        if (thread && !confirmCloseSideChat(thread)) return;
        sideChatUndoRegistry.delete(sideChatUndoKey(mainId, targetTab.threadId));
        if (thread && (thread.live || thread.acpSessionId)) void closeSideProcess(mainId, thread, get().tabs[mainId].harness);
      }

      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const removeIdx = rightPanel.tabs.findIndex((t) => t.id === rightTabId);
          if (removeIdx < 0) return { sidePanel, rightPanel };
          const removed = rightPanel.tabs[removeIdx];
          const remainingTabs = rightPanel.tabs.filter((t) => t.id !== rightTabId);

          let nextThreads = sidePanel.threads;
          if (removed.kind === "side_chat" && removed.threadId) {
            nextThreads = sidePanel.threads.filter((t) => t.id !== removed.threadId);
          }

          if (remainingTabs.length === 0) {
            return {
              sidePanel: {
                ...sidePanel,
                open: false,
                fullscreen: false,
                activeId: nextThreads[0]?.id ?? "",
                threads: nextThreads,
              },
              rightPanel: {
                ...rightPanel,
                open: false,
                fullscreen: false,
                fullscreenMainActive: false,
                activeId: "",
                tabs: [],
              },
            };
          }

          let nextRightActiveId = rightPanel.activeId;
          let nextFullscreenMainActive = rightPanel.fullscreenMainActive;
          if (rightPanel.activeId === rightTabId) {
            const adjacentIdx = Math.min(removeIdx, remainingTabs.length - 1);
            nextRightActiveId = remainingTabs[adjacentIdx].id;
            nextFullscreenMainActive = false;
          }
          const nextRightActive = remainingTabs.find((t) => t.id === nextRightActiveId);
          let nextSideActiveId = sidePanel.activeId;
          if (nextRightActive?.kind === "side_chat" && nextRightActive.threadId) {
            nextSideActiveId = nextRightActive.threadId;
          } else if (!nextThreads.some((t) => t.id === nextSideActiveId)) {
            nextSideActiveId = nextThreads[0]?.id ?? "";
          }

          return {
            sidePanel: {
              ...sidePanel,
              activeId: nextSideActiveId,
              threads: nextThreads,
            },
            rightPanel: {
              ...rightPanel,
              fullscreenMainActive: nextFullscreenMainActive,
              activeId: nextRightActiveId,
              tabs: remainingTabs,
            },
          };
        }),
      );
      if (targetTab.kind === "side_chat") {
        offerClosedSideQueue(mainId, current.sidePanel.threads.find(t => t.id === targetTab.threadId));
      }
    },

    setRightPanelFullscreen: (fullscreen, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          if (fullscreen) {
            const ready = ensureRightPanelHasTab(sidePanel, rightPanel);
            return {
              sidePanel: { ...ready.sidePanel, open: true, fullscreen: true },
              rightPanel: {
                ...ready.rightPanel,
                open: true,
                fullscreen: true,
                fullscreenMainActive: false,
              },
            };
          }
          return {
            sidePanel: { ...sidePanel, fullscreen: false },
            rightPanel: { ...rightPanel, fullscreen: false, fullscreenMainActive: false },
          };
        }),
      );
    },

    toggleRightPanelFullscreen: (tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      const current = get().rightPanels[mainId];
      get().setRightPanelFullscreen(!(current?.open && current?.fullscreen), mainId);
    },

    selectFullscreenMain: (tabId, preserveFullscreen = false) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const ready = ensureRightPanelHasTab(sidePanel, rightPanel);
          return {
            sidePanel: { ...ready.sidePanel, open: true, fullscreen: preserveFullscreen ? ready.sidePanel.fullscreen : true },
            rightPanel: {
              ...ready.rightPanel,
              open: true,
              fullscreen: preserveFullscreen ? ready.rightPanel.fullscreen : true,
              fullscreenMainActive: true,
            },
          };
        }),
      );
    },

    setRightPanelWidth: (width) => {
      const clamped = Math.round(Math.max(340, Math.min(4000, width)));
      updateWorkspace((w) => ({ ...w, rightPanelWidth: clamped }));
    },

    setReviewListWidth: (width) => {
      const clamped = Math.round(Math.max(220, Math.min(4000, width)));
      updateWorkspace((w) => ({ ...w, reviewListWidth: clamped }));
    },

    setSidebarWidth: (width) => {
      if (!Number.isFinite(width)) return;
      const clamped = Math.round(Math.max(220, Math.min(480, width)));
      updateWorkspace((w) => ({ ...w, sidebarWidth: clamped }));
    },

    setSidebarHarnessFilter: (filter) => updateWorkspace((w) => ({ ...w, sidebarHarnessFilter: filter })),

    setReviewDiffMode: (mode) => {
      updateWorkspace((w) => ({ ...w, reviewDiffMode: mode }));
    },

    setReviewDiffWrap: (wrap) => {
      updateWorkspace((w) => ({ ...w, reviewDiffWrap: wrap }));
    },

    setReviewDiffSplitRatio: (ratio) => {
      if (!Number.isFinite(ratio)) return;
      const clamped = Math.round(Math.max(0.12, Math.min(0.88, ratio)) * 1000) / 1000;
      updateWorkspace((w) => ({ ...w, reviewDiffSplitRatio: clamped }));
    },

    insertTextIntoMainDraft: (text, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !text) return;
      set((state) =>
        withTab(state, mainId, (tab) => {
          const existingPlain = segmentsToPlainText(tab.segments);
          const hasExisting = existingPlain.trim().length > 0;
          const separator = !hasExisting
            ? ""
            : existingPlain.endsWith("\n\n")
              ? ""
              : existingPlain.endsWith("\n")
                ? "\n"
                : "\n\n";
          const insertion = `${separator}${text}`;
          const nextSegments: DraftSegment[] = [...tab.segments];
          const last = nextSegments[nextSegments.length - 1];
          if (last && last.type === "text") {
            nextSegments[nextSegments.length - 1] = { type: "text", text: `${last.text}${insertion}` };
          } else {
            nextSegments.push({ type: "text", text: insertion });
          }
          return {
            ...tab,
            segments: nextSegments,
            draft: segmentsToPlainText(nextSegments),
            composerHistory: null,
          };
        }),
      );
    },

    insertQuoteIntoDraft: (rawText, tabId) => {
      const mainId = tabId ?? get().activeTabId;
      const text = normalizeQuotedText(rawText);
      if (!mainId || !text) return;
      const quoteId = `quote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      set((state) =>
        withTab(state, mainId, (tab) => {
          const nextSegments = appendQuoteSegment(tab.segments, text, quoteId);
          return {
            ...tab,
            segments: nextSegments,
            draft: segmentsToPlainText(nextSegments),
            composerHistory: null,
            composerFocusSeq: (tab.composerFocusSeq ?? 0) + 1,
          };
        }),
      );
    },

    insertCodeRefIntoDraft: (ref, tabId) => {
      const path = ref.path.trim();
      if (!path || ref.startLine < 1) return;
      const codeRefId = `coderef-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const apply = (tab: TabState): TabState => {
        const nextSegments = appendCodeRefSegment(tab.segments, {
          id: codeRefId,
          path,
          startLine: ref.startLine,
          endLine: Math.max(ref.startLine, ref.endLine),
        });
        return {
          ...tab,
          segments: nextSegments,
          draft: segmentsToPlainText(nextSegments),
          composerHistory: null,
          composerFocusSeq: (tab.composerFocusSeq ?? 0) + 1,
        };
      };
      const targetId = tabId ?? get().activeTabId;
      set((state) =>
        targetId && state.tabs[targetId]
          ? withTab(state, targetId, apply)
          : { welcomeTab: apply(state.welcomeTab) },
      );
    },

    generateCommitMessage: async (params) => {
      const state = get();
      const sourceTab = params.tabId ? state.tabs[params.tabId] : state.activeTabId ? state.tabs[state.activeTabId] : undefined;
      const settings = params.settings ?? state.settings;
      const harness = commitRuntime(settings.commitHarness, sourceTab?.harness ?? "claude");
      const unavailable = commitUnavailableReason(state, harness);
      if (unavailable) throw new Error(unavailable);
      if (params.signal?.aborted) throw createAbortError();

      if (harness === "codex" || harness === "antigravity") {
        const tab = sourceTab?.harness === harness ? sourceTab : undefined;
        const follow = settings.commitHarness === "auto";
        const modelOpt = findAcpConfigOption(tab?.chat.acp?.configOptions, "model");
        const model = follow
          ? params.model ?? modelOpt?.currentValue ?? tab?.acpConfig[modelOpt?.id ?? "model"] ?? null
          : settings.commitModel || null;
        const requestId = `${harness}-${newCommitGenProcessId()}`;
        let rejectAbort!: (err: unknown) => void;
        const abortPromise = new Promise<never>((_, reject) => {
          rejectAbort = reject;
        });
        abortPromise.catch(() => undefined);

        const onAbort = () => {
          void bridge.acpCancelCommitMessage(requestId).catch(() => undefined);
          rejectAbort(createAbortError());
        };
        params.signal?.addEventListener("abort", onAbort, { once: true });

        try {
          if (params.signal?.aborted) {
            void bridge.acpCancelCommitMessage(requestId).catch(() => undefined);
            throw createAbortError();
          }
          const genPromise = bridge.acpGenerateCommitMessage({
            requestId,
            harness,
            tabId: tab?.id,
            effort: follow ? null : settings.commitEffort || null,
            cwd: params.cwd,
            prompt: params.prompt,
            model,
          });
          genPromise.catch(() => undefined);
          const rawText = await Promise.race([genPromise, abortPromise]);
          const normalized = normalizeGeneratedCommitMessage(rawText);
          if (!normalized) {
            throw new Error(msg("未能提取到有效的提交信息"));
          }
          return normalized;
        } catch (error) {
          if (isAbortError(error) || (error as { code?: unknown } | null)?.code === "cancelled") {
            throw createAbortError();
          }
          const code = (error as { code?: unknown } | null)?.code;
          if (typeof code === "string") {
            throw new Error(startFailureText(error));
          }
          throw error instanceof Error ? error : new Error(errorText(error));
        } finally {
          params.signal?.removeEventListener("abort", onAbort);
        }
      }

      const tab = sourceTab?.harness === "claude" ? sourceTab : undefined;
      const models = resolveCatalogModels({
        tabInit: tab?.chat.init,
        lastInit: state.lastInit,
        initModelCache: state.initModelCache,
        provider: state.provider,
        guardEnabled: state.guardEnabled,
      });
      const selection = settings.commitHarness === "claude" ? settings : undefined;
      if (selection?.commitModel && !models.some((item) => item.value === selection.commitModel)) {
        throw new Error(msg("提交信息模型不可用，请在实验性功能中重新选择"));
      }
      const { model, effort } = resolveCommitGenModel(
        models,
        selection ? null : params.model ?? tab?.model ?? null,
        selection?.commitModel,
        selection?.commitEffort,
      );

      const ephemeralTabId = newCommitGenProcessId();
      let localChat = createChatState({ cwd: params.cwd, cliMode: "default" });
      let observedSessionId: string | null = null;
      let settled = false;
      let startAttempted = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      let resolveTurn!: (rawText: string) => void;
      let rejectTurn!: (err: unknown) => void;
      const turnPromise = new Promise<string>((resolve, reject) => {
        resolveTurn = resolve;
        rejectTurn = reject;
      });
      // Prevent unhandled rejection if abort/timeout fires before awaiting turnPromise.
      turnPromise.catch(() => undefined);

      const finishResolve = (text: string) => {
        if (settled) return;
        settled = true;
        resolveTurn(text);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        rejectTurn(err);
      };

      const onAbort = () => {
        finishReject(createAbortError());
      };

      const unlisten = await bridge.onSessionEvent((payload) => {
        if (payload.tabId !== ephemeralTabId || settled) return;
        const { event } = payload;

        if (event.kind === "cli") {
          const sid =
            typeof event.value.session_id === "string"
              ? event.value.session_id
              : typeof event.value.sessionId === "string"
                ? event.value.sessionId
                : null;
          if (sid && !event.value.parent_tool_use_id && (event.value.type === "system" || event.value.type === "result")) {
            observedSessionId ??= sid;
          }
          if (
            params.onRetry &&
            event.value.type === "system" &&
            event.value.subtype === "api_retry" &&
            typeof event.value.attempt === "number"
          ) {
            params.onRetry(event.value.attempt);
          }
        }

        if (event.kind === "permission_request") {
          // One-shot inspection only. Never persist permissions or open a dialog in the main tab.
          const inspect = ["Read", "Glob", "Grep", "Bash", "LS"].includes(event.toolName);
          void bridge
            .respondPermission(
              ephemeralTabId,
              event.requestId,
              inspect
                ? { behavior: "allow" }
                : { behavior: "deny", message: "Only inspect the selected changes. Do not modify files or Git state." },
              false,
            )
            .catch(() => undefined);
          return;
        }

        localChat = reduceChat(localChat, event, Date.now());

        if (event.kind === "control_error") {
          finishReject(new Error(event.error || msg("临时会话控制指令失败")));
          return;
        }

        if (event.kind === "cli" && event.value.type === "result") {
          if (localChat.authRequired) {
            finishReject(new Error(msg("Claude 未登录，请先在终端完成登录")));
            return;
          }
          const resultText =
            typeof event.value.result === "string" ? event.value.result.trim() : "";
          const assistantText = extractFinalAssistantText(localChat);
          if (event.value.is_error === true) {
            const detail = resultText || assistantText || localChat.stderrTail.at(-1) || msg("模型返回错误");
            finishReject(new Error(detail));
            return;
          }
          const raw = resultText.includes("<commit_message>")
            ? resultText
            : assistantText.includes("<commit_message>")
              ? assistantText
              : resultText || assistantText;
          if (!raw.trim()) {
            finishReject(new Error(msg("模型未返回可用的提交信息")));
            return;
          }
          finishResolve(raw);
          return;
        }

        if (event.kind === "exit") {
          if (localChat.authRequired) {
            finishReject(new Error(msg("Claude 未登录，请先在终端完成登录")));
            return;
          }
          const assistantText = extractFinalAssistantText(localChat);
          if (event.code === 0 && assistantText) {
            finishResolve(assistantText);
            return;
          }
          const detail =
            localChat.stderrTail.at(-1) ||
            msg("临时生成会话异常退出（退出码 {value}）", { value: event.code ?? msg("未知") });
          finishReject(new Error(detail));
        }
      });

      try {
        params.signal?.addEventListener("abort", onAbort, { once: true });
        if (params.signal?.aborted) {
          throw createAbortError();
        }

        const timeoutMs = params.timeoutMs ?? DEFAULT_COMMIT_GEN_TIMEOUT_MS;
        timeoutHandle = setTimeout(() => {
          finishReject(new Error(msg("生成提交信息超时，请重试")));
        }, timeoutMs);

        activeEphemeralProcesses.add(ephemeralTabId);
        startAttempted = true;
        await bridge.startSession({
          tabId: ephemeralTabId,
          cwd: params.cwd,
          model,
          effort,
          mode: "default",
          resumeSessionId: null,
          noSessionPersistence: true,
          disableTools: false,
          disableSlashCommands: true,
          strictMcpConfig: true,
          forwardSubagentText: false,
          promptSuggestions: false,
          // `--effort` alone is overridden by a `CLAUDE_CODE_EFFORT_LEVEL` in settings.json.
          pinEffort: effort !== null,
        });

        if (params.signal?.aborted) {
          throw createAbortError();
        }

        await bridge.sendUserMessage(ephemeralTabId, params.prompt, []);
        const rawText = await turnPromise;
        const normalized = normalizeGeneratedCommitMessage(rawText);
        if (!normalized) {
          throw new Error(msg("未能提取到有效的提交信息"));
        }
        return normalized;
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === "string") {
          throw new Error(startFailureText(error));
        }
        throw error instanceof Error ? error : new Error(errorText(error));
      } finally {
        settled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }
        params.signal?.removeEventListener("abort", onAbort);
        unlisten();
        activeEphemeralProcesses.delete(ephemeralTabId);
        if (startAttempted) {
          await bridge.stopSession(ephemeralTabId).catch(() => undefined);
        }
        if (
          observedSessionId &&
          !state.sessions.some((session) => session.id === observedSessionId) &&
          !Object.values(state.tabs).some((entry) => entry.chat.sessionId === observedSessionId)
        ) {
          await bridge.deleteSession(observedSessionId).catch(() => undefined);
        }
      }
    },

    forkAcpSession: async (tabId, itemId = null) => {
      if (forkInFlight.has(tabId) || recallInFlight.has(tabId)) return;
      const tab = get().tabs[tabId];
      if (!tab || !isAcp(tab.harness) || !tab.chat.sessionId ||
        tab.chat.status === "running" || tab.chat.status === "starting") return;
      if (!canLaunchTab(get(), tab) || !hasCapability(tab.harness, "session.fork")) return;
      let messageId: string | undefined;
      if (itemId !== null) {
        if (!hasCapability(tab.harness, "session.forkAt")) return;
        const target = tab.chat.items.find((item) => item.id === itemId && item.kind === "assistant");
        if (!target || target.kind !== "assistant" || !target.acpMessageId) return;
        messageId = target.acpMessageId;
      }
      // Capture this session's permission at click time, before the fork I/O.
      // Turbo is a launch setting and is not reflected in ACP's native mode.
      const sourceMode = findAcpConfigOption(tab.chat.acp?.configOptions, "mode");
      const modeId = sourceMode?.id
        ?? findAcpConfigOption(getHarnessCatalogEntry(get().harnessCatalog, tab.harness, tab.cwd)?.configOptions, "mode")?.id
        ?? "mode";
      const turbo = !isPluginId(tab.harness) && (tab.live
        ? Boolean(tab.acpSkipPermissions)
        : tab.acpConfig[modeId] === ACP_TURBO_MODE);
      const mode = turbo ? ACP_TURBO_MODE : sourceMode?.currentValue ?? tab.acpConfig[modeId];
      const initialAcpConfig = mode ? { [modeId]: mode } : undefined;
      const targetKey = itemId ?? "__acp__";
      forkInFlight.add(tabId);
      set((state) => ({ forkingTabs: { ...state.forkingTabs, [tabId]: targetKey } }));
      try {
        const nativeId = nativeSessionId(tab.harness, tab.chat.sessionId);
        const fork = messageId
          ? await bridge.acpForkSession(tab.harness, nativeId, tab.cwd, messageId)
          : await bridge.acpForkSession(tab.harness, nativeId, tab.cwd);
        if (!fork || fork === nativeId) throw new Error(msg("运行环境未返回独立的分叉会话"));
        const id = sessionKeyFor(tab.harness, fork);
        const title = msg("{projectName}（分叉）", { projectName: tab.title ?? firstUserTitle(tab) ?? tab.projectName });
        if (tab.harness === "codex") {
          linkCodex([id]);
          set(state => ({ sessions: mergeCodex(state.sessions, [{ id, title, source: "Helm", cwd: tab.cwd, modifiedAtMs: Date.now() }]) }));
        } else if (tab.harness === "kimi") {
          linkKimi([id]);
          set(state => ({ sessions: mergeKimi(state.sessions, [{ sessionId: id, cwd: tab.cwd, title, updatedAt: new Date().toISOString() }]) }));
        }
        get().renameSession(id, title);
        await get().openSession({ harness: tab.harness, id, cwd: tab.cwd, path: "",
          projectName: tab.projectName, title, modifiedAtMs: Date.now() }, initialAcpConfig);
        if (tab.harness !== "codex") scheduleAcpList(true);
      } catch (error) {
        notice(tabId, msg("无法分叉会话：{error}", { error: errorText(error) }));
      } finally {
        forkInFlight.delete(tabId);
        set((state) => {
          if (!(tabId in state.forkingTabs)) return {};
          const next = { ...state.forkingTabs };
          delete next[tabId];
          return { forkingTabs: next };
        });
      }
    },

    forkFromMessage: async (tabId, itemId) => {
      if (forkInFlight.has(tabId) || recallInFlight.has(tabId)) return;
      const tab = get().tabs[tabId];
      if (!tab || isAcp(tab.harness)) return;

      let cutIndex = tab.chat.items.length;
      let targetUuid: string | null = null;
      if (itemId !== null) {
        const idx = tab.chat.items.findIndex((item) => item.id === itemId);
        if (idx < 0) return;
        cutIndex = idx + 1;
        const target = tab.chat.items[idx];
        if (target.kind === "assistant" || target.kind === "user") {
          targetUuid = target.uuid ?? null;
        }
      }

      const targetKey = itemId ?? "__tail__";
      forkInFlight.add(tabId);
      set((state) => ({ forkingTabs: { ...state.forkingTabs, [tabId]: targetKey } }));

      try {
        const baseTitle = tab.title ?? firstUserTitle(tab) ?? tab.projectName;
        const forkTitle = msg("{baseTitle} (分叉)", { baseTitle });
        const newId = newTabId();

        if (tab.chat.sessionId) {
          try {
            const loaded = await bridge.forkSession(tab.chat.sessionId, targetUuid);
            const cwd = loaded.cwd || tab.cwd;
            freezeManualProjectOrder([cwd]);
            const forkedTab = makeTab(
              {
                id: newId,
                harness: "claude",
                cwd,
                title: forkTitle,
                mode: tab.mode,
                model: tab.model,
                effort: tab.effort,
              },
              get().settings,
            );
            const chat = reduceChat(
              createChatState({ cwd }),
              {
                kind: "local_history",
                sessionId: loaded.sessionId,
                cwd,
                truncated: loaded.truncated,
                lines: loaded.lines,
              },
              Date.now(),
            );
            const forkNow = Date.now();
            set((state) => ({
              tabs: { ...state.tabs, [newId]: { ...forkedTab, chat, lastActiveAt: forkNow, updatedAt: forkNow } },
              activeTabId: newId,
              recentProjects: rememberProject(state.recentProjects, cwd),
            }));
            scheduleSessionRefresh();
            void get().syncTabSubagents(newId);
            return;
          } catch {
            // Fall back to in-memory clone when session file is not yet persisted on disk
          }
        }

        const clonedItems = settleClonedItems(tab.chat.items.slice(0, cutIndex));
        const clonedChat = createChatState({
          cwd: tab.cwd,
          model: tab.model ?? tab.chat.model,
          cliMode: tab.chat.cliMode,
          init: tab.chat.init,
          items: clonedItems,
          seq: tab.chat.seq,
        });
        const forkedTab = makeTab(
          {
            id: newId,
            harness: "claude",
            cwd: tab.cwd,
            title: forkTitle,
            mode: tab.mode,
            model: tab.model,
            effort: tab.effort,
            chat: clonedChat,
          },
          get().settings,
        );
        freezeManualProjectOrder([tab.cwd]);
        set((state) => ({
          tabs: { ...state.tabs, [newId]: forkedTab },
          activeTabId: newId,
          recentProjects: rememberProject(state.recentProjects, tab.cwd),
        }));
        get().showToast(msg("已从当前对话创建分叉会话"), "info");
      } finally {
        forkInFlight.delete(tabId);
        set((state) => {
          if (!(tabId in state.forkingTabs)) return {};
          const next = { ...state.forkingTabs };
          delete next[tabId];
          return { forkingTabs: next };
        });
      }
    },

    recallMessage: async (tabId, itemId) => {
      if (recallInFlight.has(tabId)) return;
      const tab = get().tabs[tabId];
      if (!tab || (isAcp(tab.harness) && tab.harness !== "codex") || tab.chat.status === "running" || tab.chat.status === "starting" || forkInFlight.has(tabId)) return;
      const itemIndex = tab.chat.items.findIndex((item) => item.id === itemId);
      if (itemIndex < 0) return;
      const item = tab.chat.items[itemIndex];
      if (item.kind !== "user") return;

      recallInFlight.add(tabId);
      set((state) => ({ recallingTabs: { ...state.recallingTabs, [tabId]: itemId } }));
      try {
        const visibleUserItems = tab.chat.items.filter((entry) => entry.kind === "user");
        const userTurnIndex = visibleUserItems.findIndex((entry) => entry.id === itemId);
        const userTurnsFromEnd = userTurnIndex >= 0 ? visibleUserItems.length - 1 - userTurnIndex : undefined;
        const hasLiveSideChat = Boolean(get().sideChats[tabId]?.threads.some((t) => t.live));
        if (tab.harness !== "codex" && (tab.live || hasLiveSideChat)) {
          await get().stopProcess(tabId);
        }

        let nextSessionId: string | undefined = tab.chat.sessionId;
        if (tab.harness === "codex") {
          if (!tab.live || !tab.chat.sessionId || !item.codexRevertId) return;
          try {
            await bridge.codexRevert(tabId, tab.chat.sessionId, item.codexRevertId);
          } catch (error) {
            get().showToast(msg("撤回失败：") + errorText(error), "error");
            return;
          }
          if (get().tabs[tabId]?.chat.sessionId !== tab.chat.sessionId) return;
        } else if (tab.chat.sessionId) {
          try {
            const rewound = await bridge.rewindSession(
              tab.chat.sessionId,
              item.uuid ?? null,
              userTurnIndex,
              userTurnsFromEnd,
            );
            nextSessionId = rewound.sessionId ?? undefined;
          } catch (error) {
            get().showToast(msg("撤回失败：") + errorText(error), "error");
            return;
          }
        }

        dispatchLocal(tabId, { kind: "local_rewind", beforeItemId: itemId, sessionId: nextSessionId });

        const restoredAttachments = reindexAttachments(item.attachments ?? imagesToAttachments(item.images));
        const restoredSegments = item.segments
          ? syncMentionLabels(item.segments, restoredAttachments)
          : parseMarkdownQuotesToSegments(item.text, restoredAttachments);
        const restoredDraft = segmentsToPlainText(restoredSegments);
        const restoredImages = attachmentsToUserImages(restoredAttachments);
        const recalledSnapshot: ComposerDraftSnapshot = {
          draft: restoredDraft,
          segments: restoredSegments,
          attachments: restoredAttachments,
          images: restoredImages,
        };

        set((state) =>
          withTab(state, tabId, (t) => {
            const remainingHistory = collectPromptHistory(t.chat.items);
            const currentSnapshot: ComposerDraftSnapshot = {
              draft: t.draft,
              segments: t.segments,
              attachments: t.attachments,
              images: t.images,
            };
            const nextHistory = preserveDisplacedDraftOnRecall(
              remainingHistory,
              t.composerHistory ?? null,
              currentSnapshot,
              recalledSnapshot,
            );
            mainComposerUndoRegistry.onHistoryStep(
              tabId,
              {
                segments: restoredSegments,
                attachments: restoredAttachments,
                caret: { kind: "end" },
              },
              nextHistory !== null,
              Boolean(t.composerHistory),
            );
            return {
              ...t,
              draft: restoredDraft,
              segments: restoredSegments,
              attachments: restoredAttachments,
              images: restoredImages,
              composerHistory: nextHistory,
              composerFocusSeq: (t.composerFocusSeq ?? 0) + 1,
              lastError: false,
            };
          }),
        );

        get().showToast(msg("已撤回，提问已放回输入框"), "info");
        if (tab.chat.sessionId) {
          if (tab.harness === "codex") void refreshCodexSessions([tab.chat.sessionId]);
          else scheduleSessionRefresh();
        }
      } finally {
        recallInFlight.delete(tabId);
        set((state) => {
          if (!(tabId in state.recallingTabs)) return {};
          const next = { ...state.recallingTabs };
          delete next[tabId];
          return { recallingTabs: next };
        });
      }
    },

    togglePin: (key) => updateWorkspace((w) => ({ ...w, pinnedIds: toggleInList(w.pinnedIds, key) })),

    toggleArchive: (key) => updateWorkspace((w) => ({
      ...w,
      archivedIds: toggleInList(w.archivedIds, key),
      // Give a restored session a fresh interval without changing its conversation date.
      ...(w.archivedIds.includes(key) && { unarchivedAt: { ...w.unarchivedAt, [key]: Date.now() } }),
    })),

    archiveInactiveSessions: (plans) => {
      const state = get();
      const { settings, workspace } = state;
      const days = settings.autoArchiveDays;
      if (!state.booted || state.settingsOpen || !settings.autoArchiveEnabled || !Number.isSafeInteger(days) || days < 1) return;
      const cutoff = Date.now() - days * 86_400_000;
      const keep = new Set([...workspace.archivedIds, ...workspace.pinnedIds]);
      if (pendingAcpRestore) keep.add(pendingAcpRestore.sessionId);
      for (const plan of plans) {
        if (isSessionSchedule(plan) && (plan.status === "active" || plan.runs[0]?.status === "running")) {
          keep.add(plan.target.sessionId);
        }
      }

      const drafts = loadDraftStore();
      const draftKeys = new Set([...Object.keys(drafts.main), ...Object.keys(drafts.side).map(key => key.split("\n")[0])]);
      // Archive membership is keyed by session ID. Check every matching tab and history
      // record, including those outside the current view, before making a single write.
      const activity = new Map<string, number>();
      const record = (id: string, harness: HarnessId, cwd: string, time: number) => {
        if (!id || keep.has(id)) return;
        if (draftKeys.has(draftSessionKey(harness, id)) || routerPath(cwd) ||
            routerPath(resolveTopLevelProjectCwd(cwd, workspace.worktreeSpaces))) {
          keep.add(id);
          return;
        }
        activity.set(id, Math.max(activity.get(id) ?? 0, time));
      };
      for (const session of state.sessions) {
        record(session.id, session.harness, session.cwd, session.modifiedAtMs);
      }
      for (const tab of Object.values(state.tabs)) {
        const id = tab.chat.sessionId;
        if (!id) continue;
        const hasSideWork = state.sideChats[tab.id]?.threads.some(thread =>
          isSideChatThreadBusy(thread) || hasSideChatThreadDraft(thread) ||
          thread.chat.pending.length || thread.queuedPrompts?.length || thread.chat.shellTasks.some(task => task.backgrounded)
        );
        if (tab.id === state.activeTabId || keep.has(tab.id) || groupOf(tab) || isTabBusyForSchedule(state, tab) ||
            tabHasDraftContent(tab) || tab.chat.shellTasks.some(task => task.backgrounded) || hasSideWork) {
          keep.add(id);
          continue;
        }
        record(id, tab.harness, tab.cwd, Math.max(tab.updatedAt ?? 0, tab.task?.finished ?? 0, tab.task?.activity ?? 0));
      }
      const keys: string[] = [];
      for (const [id, time] of activity) {
        if (!keep.has(id) && time > 0 && Math.max(time, workspace.unarchivedAt?.[id] ?? 0) < cutoff) keys.push(id);
      }
      state.archiveSessions(keys);
    },

    archiveSessions: (keys) => {
      if (keys.length === 0) return;
      const state = get();
      const existing = new Set(state.workspace.archivedIds);
      const pinned = new Set(state.workspace.pinnedIds);
      const liveKeys = new Set<string>();
      for (const summary of state.sessions) {
        if (summary.id) liveKeys.add(summary.id);
      }
      const busyKeys = new Set<string>();
      for (const tab of Object.values(state.tabs)) {
        const tabKey = tab.chat.sessionId ?? tab.id;
        if (tabKey) liveKeys.add(tabKey);
        if (tabKey && isBusyTab(tab)) busyKeys.add(tabKey);
      }
      const seen = new Set<string>();
      const additions: string[] = [];
      for (const key of keys) {
        if (
          !key ||
          seen.has(key) ||
          existing.has(key) ||
          pinned.has(key) ||
          !liveKeys.has(key) ||
          busyKeys.has(key)
        ) {
          continue;
        }
        seen.add(key);
        additions.push(key);
      }
      if (additions.length === 0) return;
      updateWorkspace((w) => ({ ...w, archivedIds: [...w.archivedIds, ...additions] }));
    },

    deleteArchivedSession: (key) => deleteArchivedOne(key, false),

    deleteAllArchivedSessions: async (confirmedKeys) => {
      // Automatic archiving can add sessions while the confirmation dialog is open.
      const archived = confirmedKeys ?? get().workspace.archivedIds;
      if (archived.length === 0) return 0;
      let deleted = 0;
      let failed = 0;
      let waitingForExit = false;
      for (const key of archived) {
        if (!get().workspace.archivedIds.includes(key)) continue;
        const current = get();
        const tab = Object.values(current.tabs).find((item) => item.id === key || item.chat.sessionId === key);
        const session = current.sessions.find((item) => item.id === key);
        if (!tab && !session) continue;
        const ok = await deleteArchivedOne(key, true);
        if (ok) deleted += 1;
        else {
          failed += 1;
          if (get().toast?.text === msg("会话仍在退出，请稍后再删")) waitingForExit = true;
        }
      }
      if (waitingForExit) {
        get().showToast(msg("会话仍在退出，请稍后再删"), "error");
      } else if (failed > 0 && deleted > 0) {
        get().showToast(msg("已删除 {deleted} 个已归档会话，{failed} 个删除失败", { deleted, failed }), "warn");
      } else if (failed > 0) {
        get().showToast(msg("清空已归档会话失败（{failed} 个未能删除）", { failed }), "warn");
      } else if (deleted > 0) {
        get().showToast(msg("已删除 {deleted} 个已归档会话", { deleted }), "info");
      }
      return deleted;
    },

    addProject: (cwd) => {
      if (routerPath(cwd)) return;
      freezeManualProjectOrder([cwd]);
      updateWorkspace((w) => ({
        ...w,
        managedProjects: w.managedProjects.includes(cwd) ? w.managedProjects : [...w.managedProjects, cwd],
      }));
    },

    removeProject: (cwd) => {
      const state = get();
      const entries = buildEntries(state.sessions, Object.values(state.tabs), state.workspace);
      const { removable } = collectSidebarProjects(entries, state.workspace, state.recentProjects);
      if (!removable.has(cwd)) return;
      const keep = (path: string) => resolveTopLevelProjectCwd(path, state.workspace.worktreeSpaces) !== cwd;
      const recentProjects = state.recentProjects.filter(keep);
      const workspace = {
        ...state.workspace,
        managedProjects: state.workspace.managedProjects.filter(keep),
        manualProjectOrder: state.workspace.manualProjectOrder.filter(keep),
        collapsedProjects: state.workspace.collapsedProjects.filter(keep),
      };
      saveRecentProjects(recentProjects);
      saveWorkspaceMeta(workspace);
      set({ workspace, recentProjects, sidebarProject: state.sidebarProject === cwd ? null : state.sidebarProject });
      if (!keep(state.welcomeTab.cwd) && !tabHasDraftContent(state.welcomeTab)) {
        get().setWelcomeCwd(resolveDefaultWelcomeCwd(recentProjects, workspace, state.sessions));
      }
    },

    renameSession: (key, title) => {
      const trimmed = title.trim();
      updateWorkspace((w) => {
        const nextAliases = { ...w.sessionAliases };
        if (trimmed) nextAliases[key] = trimmed;
        else delete nextAliases[key];
        const routerTitleAt = { ...w.routerTitleAt };
        delete routerTitleAt[key];
        return { ...w, sessionAliases: nextAliases, routerTitleAt };
      });
      const state = get();
      const matchingTab = state.tabs[key] ?? Object.values(state.tabs).find((t) => t.chat.sessionId === key);
      if (matchingTab) {
        set((s) => withTab(s, matchingTab.id, (t) => ({ ...t, title: trimmed || null })));
      }
      const sessionId =
        matchingTab?.chat.sessionId ??
        (state.sessions.some((s) => s.id === key) ? key : (!key.startsWith("tab-") ? key : null));
      const harness = matchingTab?.harness ?? state.sessions.find((s) => s.id === sessionId)?.harness;
      if (sessionId && trimmed && !isAcp(harness ?? "claude")) {
        void bridge.renameSession(sessionId, trimmed).then(() => {
          scheduleSessionRefresh();
        }).catch(() => undefined);
      }
    },

    setSidebarTab: (sidebarTab) => updateWorkspace((w) => ({ ...w, sidebarTab })),

    setSidebarView: (sidebarView) => {
      if (sidebarView !== "cards") set({ sidebarProject: null });
      updateWorkspace((w) => ({ ...w, sidebarView, sidebarTab: sidebarView === "cards" ? "active" : w.sidebarTab }));
    },

    setSidebarNavStyle: (sidebarNavStyle) =>
      updateWorkspace((w) => ({ ...w, sidebarNavStyle })),

    setSidebarSort: (sidebarSort) => {
      if (sidebarSort === "manual") {
        const state = get();
        const currentOrder = computeCurrentProjectOrder({
          sessions: state.sessions,
          tabs: Object.values(state.tabs),
          workspace: state.workspace,
          recentProjects: state.recentProjects,
        });
        updateWorkspace((w) => ({
          ...w,
          sidebarSort,
          manualProjectOrder: mergeMissingOrder(w.manualProjectOrder, currentOrder),
        }));
        return;
      }
      updateWorkspace((w) => ({ ...w, sidebarSort }));
    },

    toggleSidebarCollapsed: () => updateWorkspace((w) => ({ ...w, sidebarCollapsed: !w.sidebarCollapsed })),

    toggleProjectCollapsed: (cwd) =>
      updateWorkspace((w) => ({ ...w, collapsedProjects: toggleInList(w.collapsedProjects, cwd) })),

    moveSessionOrder: (fromKey, toKey, seedKeys) => {
      if (fromKey === toKey) return;
      updateWorkspace((w) => {
        const order = reorderManualList(w.manualOrder, fromKey, toKey, seedKeys);
        return order === w.manualOrder ? w : { ...w, manualOrder: order };
      });
    },

    moveProjectOrder: (fromCwd, toCwd, seedCwds) => {
      if (fromCwd === toCwd) return;
      const state = get();
      const baseCwds = seedCwds ?? computeCurrentProjectOrder({
        sessions: state.sessions,
        tabs: Object.values(state.tabs),
        workspace: state.workspace,
        recentProjects: state.recentProjects,
      });
      updateWorkspace((w) => {
        const order = reorderManualList(w.manualProjectOrder, fromCwd, toCwd, baseCwds);
        return order === w.manualProjectOrder ? w : { ...w, manualProjectOrder: order };
      });
    },

    moveProjectCard: (fromId, toId, seedIds) => {
      if (!fromId || !toId || fromId === toId) return;
      const state = get();
      const fallbackIds = computeCurrentProjectOrder({
        sessions: state.sessions,
        tabs: Object.values(state.tabs),
        workspace: state.workspace,
        recentProjects: state.recentProjects,
      });
      if (state.workspace.archivedIds.length > 0) {
        const index = Math.max(0, Math.min(fallbackIds.length, state.workspace.archivedCardIndex));
        fallbackIds.splice(index, 0, ARCHIVED_CARD_ID);
      }
      const baseIds = seedIds && seedIds.length > 0 ? seedIds : fallbackIds;
      const nextIds = reorderManualList(baseIds, fromId, toId);
      if (nextIds === baseIds) return;
      const prevProjects = baseIds.filter((id) => id !== ARCHIVED_CARD_ID);
      const nextProjects = nextIds.filter((id) => id !== ARCHIVED_CARD_ID);
      const projectsChanged =
        prevProjects.length !== nextProjects.length ||
        prevProjects.some((cwd, idx) => cwd !== nextProjects[idx]);
      const nextArchivedIndex = nextIds.indexOf(ARCHIVED_CARD_ID);
      updateWorkspace((w) => {
        let manualProjectOrder = w.manualProjectOrder;
        if (projectsChanged) {
          const projectSet = new Set(nextProjects);
          const others = w.manualProjectOrder.filter((cwd) => !projectSet.has(cwd));
          manualProjectOrder = [...others, ...nextProjects];
        }
        const archivedCardIndex = nextArchivedIndex >= 0 ? nextArchivedIndex : w.archivedCardIndex;
        if (manualProjectOrder === w.manualProjectOrder && archivedCardIndex === w.archivedCardIndex) {
          return w;
        }
        return { ...w, manualProjectOrder, archivedCardIndex };
      });
    },
  };
});

// Model-source switches stop every live claude; the sessions stay and resume on the next send.
async function stopLiveTabs(): Promise<string[]> {
  const state = useApp.getState();
  const liveMain = liveTabs(state).filter((tab) => !isAcp(tab.harness));
  const stoppedIds = new Set(liveMain.map((tab) => tab.id));

  for (const tab of liveMain) {
    await state.stopProcess(tab.id);
  }
  for (const [mainId, panel] of Object.entries(state.sideChats)) {
    if (!isAcp(state.tabs[mainId]?.harness ?? "claude") && !stoppedIds.has(mainId) && panel.threads.some((t) => t.live)) {
      await state.stopProcess(mainId);
    }
  }
  for (const ephemeralId of [...activeEphemeralProcesses]) {
    await bridge.stopSession(ephemeralId).catch(() => undefined);
  }
  return liveMain.map((tab) => tab.id);
}

function reclaimable(state:AppState, tabId:string) {
  return liveTabs(state)
    .filter(t=> t.id !== tabId && t.live && hasCapability(t.harness, "session.resume") && !modeSwitchInFlight.has(t.id) &&
      !recallInFlight.has(t.id) && !preparingMainPrompts.has(t.id) && !loadingHistory.has(t.id) &&
      t.chat.status === "idle" && !t.startingPrompt && !t.chat.pending.length &&
      !t.injectedPrompts.length && !t.chat.shellTasks.some(c=>c.backgrounded))
    .sort((a,b)=>a.lastActiveAt-b.lastActiveAt);
}

function canReserve(state:AppState, tabId:string) {
  return state.tabs[tabId]?.live ||
    liveTabs(state).length - reclaimable(state,tabId).length < state.settings.maxLiveProcesses;
}

export function hasScheduleSlot(tabId = ""): boolean {
  const state = useApp.getState();
  return state.booted && !state.switchingGuard && canReserve(state, tabId);
}

export function findScheduleTargetTab(
  state: Pick<AppState, "tabs">,
  plan: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
): TabState | undefined {
  if (!isSessionSchedule(plan) || !plan.target.sessionId) return undefined;
  const { harness } = plan.runtime;
  const { cwd, target } = plan;
  if (target.tabId) {
    const byTab = state.tabs[target.tabId];
    if (
      byTab &&
      byTab.harness === harness &&
      byTab.cwd === cwd &&
      byTab.chat.sessionId === target.sessionId
    ) {
      return byTab;
    }
  }
  return Object.values(state.tabs).find(
    (t) => t.harness === harness && t.cwd === cwd && t.chat.sessionId === target.sessionId,
  );
}

export function findScheduleTargetSession(
  state: Pick<AppState, "sessions">,
  plan: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
): SessionSummary | undefined {
  if (!isSessionSchedule(plan) || !plan.target.sessionId) return undefined;
  const { harness } = plan.runtime;
  const { cwd, target } = plan;
  return state.sessions.find(
    (s) => (s.harness ?? "claude") === harness && s.id === target.sessionId && s.cwd === cwd,
  );
}

export function scheduleTabWaitReason(
  state: Pick<AppState, "switchingModeTabs" | "recallingTabs" | "forkingTabs">,
  tab: TabState,
) {
  if (tab.chat.pending.length) return "permission";
  if (tab.restoring || tab.chat.acp?.replay || loadingHistory.has(tab.id)) return "history";
  if (modeSwitchInFlight.has(tab.id) || state.switchingModeTabs[tab.id]) return "permissionChange";
  if (tab.chat.status === "running" || tab.injectedPrompts.length) return "reply";
  if (tab.chat.status === "starting" || tab.startingPrompt || tab.sending ||
      preparingMainPrompts.has(tab.id) || mainStartsInFlight.has(tab.id) ||
      mainStopsInFlight.has(tab.id) || authRecycleInFlight.has(tab.id) ||
      recallInFlight.has(tab.id) || forkInFlight.has(tab.id) ||
      state.recallingTabs[tab.id] || state.forkingTabs[tab.id]) return "session";
  if (tab.queuedPrompts.length) return "queue";
  return null;
}

export function isTabBusyForSchedule(
  state: Pick<AppState, "switchingModeTabs" | "recallingTabs" | "forkingTabs">,
  tab: TabState,
): boolean {
  return scheduleTabWaitReason(state, tab) !== null;
}

export function isScheduleRuntimePending(harness: HarnessId): boolean {
  const state = useApp.getState();
  if (!state.booted || state.switchingGuard) return true;
  if (harness === "claude") {
    if (state.guardEnabled === null) return true;
    if (state.guardEnabled === false) return state.localClaudeBin === undefined;
    return state.guard === null;
  }
  if (isPluginId(harness)) {
    const plugin = state.plugins.find((p) => p.id === harness);
    return plugin ? plugin.status === "checking" : !state.pluginsLoaded;
  }
  return state.detectingHarnesses && state.harnessStatuses[harness] === undefined;
}

export function isScheduleSessionDiscoveryPending(
  harness: HarnessId,
  state: Pick<
    AppState,
    "booted" | "switchingGuard" | "sessionsLoaded" | "plugins" | "pluginsLoaded" | "harnessStatuses"
  > = useApp.getState(),
): boolean {
  if (!state.booted || state.switchingGuard) return true;
  if (harness === "claude") return state.sessionsLoaded.claude === false;
  if (isPluginId(harness)) {
    const plugin = state.plugins.find((p) => p.id === harness);
    if (!state.pluginsLoaded || plugin?.status === "checking") return true;
    return acpListsInFlight.has(harness);
  }
  if (harness === "codex") {
    if (state.sessionsLoaded.codex === false) return true;
    return Boolean(codexSyncInFlight) || (state.harnessStatuses.codex === undefined && !state.sessionsLoaded.codex);
  }
  if (state.sessionsLoaded[harness] === false) return true;
  return acpListsInFlight.has(harness) || (state.harnessStatuses[harness] === undefined && !state.sessionsLoaded[harness]);
}

export interface SendScheduledOptions {
  runId?: string;
  onTargetTab?: (tabId: string, sessionId?: string) => void;
}

function checkSchedulePermissions(runtime: ScheduleRuntime, tab: TabState | undefined) {
  if (!tab) throw new Error(msg("暂时找不到原会话，可能已被移除"));
  if (!schedulePermissionsMatch(runtime, currentTabPermissions(useApp.getState(), tab))) {
    throw new Error(msg("会话权限已变化，本次未发送。请编辑定时消息并重新确认权限。"));
  }
}

// Keep the foreground tab, unsent drafts and model defaults untouched. The
// ordinary queue path owns process startup, permissions, Review and retries.
export async function sendScheduledMessage(
  tabId: string,
  input: ScheduledMessage,
  options?: SendScheduledOptions,
): Promise<void> {
  flushEvents();
  const initialState = useApp.getState();
  const { cwd, runtime, title, message } = input;
  if (!validPlan(input) || routerPath(cwd)) {
    throw new Error(msg("定时消息配置无效"));
  }
  const issue = scheduleAttachmentIssue(runtime.harness, input.attachments);
  if (issue) throw new Error(issue);

  if (!isSessionSchedule(input)) {
    if (!tabId || initialState.tabs[tabId]) {
      throw new Error(msg("定时消息配置无效"));
    }
    const tab = makeTab({
      id: tabId, cwd, title, harness: runtime.harness, mode: runtime.mode,
      model: runtime.model, effort: runtime.effort, acpConfig: { ...runtime.acpConfig },
      modelTouched: true, effortTouched: !!runtime.effort,
    }, initialState.settings);
    if (!canLaunchTab(initialState, tab)) throw new Error(tabUnavailableReason(initialState, tab));
    useApp.setState(s => ({ tabs: { ...s.tabs, [tabId]: tab } }));
    const started = await sendQueuedPrompt(tabId, message, false, undefined, undefined, input.attachments, {
      scheduleRunId: options?.runId, scheduleRuntime: runtime,
    });
    if (!started) {
      const latest = useApp.getState().tabs[tabId];
      throw new Error(latest?.task?.error || msg("无法发送定时消息，请检查运行环境"));
    }
    return;
  }

  // Session-targeted delivery: NEVER fall back to creating a new unrelated chat.
  let state = initialState;
  let targetTab = findScheduleTargetTab(state, input);
  let matchedSummary: SessionSummary | undefined;
  let createdRestoredTabId: string | null = null;

  const cleanupRestoredTab = () => {
    if (!createdRestoredTabId) return;
    const currentState = useApp.getState();
    const current = currentState.tabs[createdRestoredTabId];
    if (
      current &&
      currentState.activeTabId !== createdRestoredTabId &&
      !current.live &&
      current.chat.items.length === 0 &&
      current.queuedPrompts.length === 0
    ) {
      useApp.setState((s) => {
        const nextTabs = { ...s.tabs };
        delete nextTabs[createdRestoredTabId!];
        return { tabs: nextTabs };
      });
    }
  };

  if (!targetTab) {
    if (!input.target.sessionId) {
      throw new Error(msg("暂时找不到原会话，可能已被移除"));
    }
    const probe = makeTab({
      id: tabId && !state.tabs[tabId] ? tabId : newTabId(),
      cwd,
      title: input.target.title || title,
      harness: runtime.harness,
      mode: runtime.mode,
      model: runtime.model,
      effort: runtime.effort,
      acpConfig: { ...runtime.acpConfig },
    }, state.settings);
    if (!canLaunchTab(state, probe)) throw new Error(tabUnavailableReason(state, probe));
    if (!hasCapability(runtime.harness, "session.resume")) {
      throw new Error(msg("此运行环境不支持恢复会话"));
    }
    matchedSummary = findScheduleTargetSession(state, input);
    if (!matchedSummary && runtime.harness === "claude") {
      await state.refreshSessions();
      state = useApp.getState();
      targetTab = findScheduleTargetTab(state, input);
      if (!targetTab) matchedSummary = findScheduleTargetSession(state, input);
    }
    if (!targetTab && !matchedSummary) {
      throw new Error(msg("暂时找不到原会话，可能已被移除"));
    }
    if (!targetTab && matchedSummary) {
      if (!canReserve(state, "")) {
        throw new Error(msg("已达到 {limit} 个会话的运行上限", { limit: state.settings.maxLiveProcesses }));
      }
      const restoredId = tabId && !state.tabs[tabId] ? tabId : newTabId();
      const restoredTab = makeTab({
        id: restoredId,
        cwd,
        title: matchedSummary.title || input.target.title || title,
        harness: runtime.harness,
        mode: runtime.mode,
        model: runtime.model,
        effort: runtime.effort,
        acpConfig: { ...runtime.acpConfig },
        modelTouched: runtime.model !== null,
        effortTouched: !!runtime.effort,
        updatedAt: matchedSummary.modifiedAtMs ?? 0,
        task: { restored: true, paused: true },
        chat: createChatState({
          cwd,
          sessionId: input.target.sessionId,
          harness: runtime.harness,
          cliMode: runtime.mode === "bypass" ? "default" : runtime.mode,
        }),
      }, state.settings);
      useApp.setState((s) => ({ tabs: { ...s.tabs, [restoredId]: restoredTab } }));
      targetTab = restoredTab;
      createdRestoredTabId = restoredId;
    }
  }

  if (!targetTab) throw new Error(msg("暂时找不到原会话，可能已被移除"));
  options?.onTargetTab?.(targetTab.id, targetTab.chat.sessionId);

  state = useApp.getState();
  targetTab = state.tabs[targetTab.id];
  if (!targetTab) throw new Error(msg("暂时找不到原会话，可能已被移除"));
  if (!canLaunchTab(state, targetTab)) {
    cleanupRestoredTab();
    throw new Error(tabUnavailableReason(state, targetTab));
  }
  if (!targetTab.live && targetTab.chat.sessionId && !hasCapability(targetTab.harness, "session.resume")) {
    cleanupRestoredTab();
    throw new Error(msg("此运行环境不支持恢复会话"));
  }
  if (rejectsImages(targetTab) && input.attachments?.some((att) => att.kind === "image")) {
    cleanupRestoredTab();
    throw new Error(msg("此运行环境不支持图片"));
  }
  if (!hasCapability(targetTab.harness, "chat.files") && input.attachments?.some((att) => att.kind !== "image")) {
    cleanupRestoredTab();
    throw new Error(msg("此运行环境不支持文件引用"));
  }

  checkSchedulePermissions(runtime, targetTab);
  if (targetTab.task?.restored) {
    let summaryForRestore = matchedSummary ?? findScheduleTargetSession(state, input);
    if (!summaryForRestore && targetTab.harness === "claude" && targetTab.chat.sessionId) {
      await state.refreshSessions();
      summaryForRestore = findScheduleTargetSession(useApp.getState(), input);
    }
    const loaded = await restoreHistory(targetTab.id, summaryForRestore);
    flushEvents();
    const latest = useApp.getState().tabs[targetTab.id];
    if (!loaded || !latest || latest.task?.restored) {
      const reason = latest?.task?.error || msg("无法恢复原会话，已取消自动发送");
      cleanupRestoredTab();
      throw new Error(reason);
    }
    if (rejectsImages(latest) && input.attachments?.some((att) => att.kind === "image")) {
      throw new Error(msg("此运行环境不支持图片"));
    }
    if (createdRestoredTabId && latest.chat.sessionId) {
      const sKey = draftSessionKey(latest.harness, latest.chat.sessionId);
      hydrateTabDraftIfEmpty(latest.id, sKey);
      restoreSessionWorkbenchAndSideDrafts(latest.id, sKey, latest.harness, latest.cwd, { applyWidth: false });
      targetTab = useApp.getState().tabs[latest.id] ?? latest;
    } else {
      targetTab = latest;
    }
  }

  state = useApp.getState();
  targetTab = state.tabs[targetTab.id];
  if (!targetTab) throw new Error(msg("暂时找不到原会话，可能已被移除"));
  if (isTabBusyForSchedule(state, targetTab)) {
    throw new Error(msg("原会话正在运行中，本次定时发送未执行"));
  }

  const started = await sendQueuedPrompt(targetTab.id, message, false, undefined, undefined, input.attachments, {
    scheduleRunId: options?.runId, scheduleRuntime: runtime,
  });
  if (!started) {
    const latest = useApp.getState().tabs[targetTab.id];
    throw new Error(latest?.task?.error || msg("原会话当前无法发送，已取消本次定时发送"));
  }
}

async function ensureFreshAuthBeforeSend(tabId: string): Promise<void> {
  const tab = useApp.getState().tabs[tabId];
  if (!tab?.live) return;
  let shouldRecycle = Boolean(tab.authStale);
  if (!shouldRecycle && tab.lastQuotaOrAuthError) {
    const changed = await bridge.checkHarnessAuth?.(tab.harness, true).catch(() => false);
    const latest = useApp.getState().tabs[tabId];
    if (!latest?.live) return;
    shouldRecycle = Boolean(changed || latest.authStale);
  }
  if (!shouldRecycle) return;
  const latest = useApp.getState().tabs[tabId];
  if (!latest?.live) return;
  useApp.setState((s) =>
    withTab(s, tabId, (t) => ({
      ...t,
      live: false,
      authStale: false,
      lastQuotaOrAuthError: false,
    })),
  );
  await stopProcessForAuthRecycle(tabId, latest.harness);
}

function removeUnsentUser(chat: ChatState, id: string | undefined): ChatState {
  if (!id) return chat;
  return { ...chat, items: chat.items.filter(item => item.kind !== "user" || item.id !== id) };
}

function prepareMainPrompt(tabId: string, onCancel: () => void): MainPromptPreparation {
  const preparation = {
    cancelled: false, dispatched: false, onCancel, provisionalItems: new Set<Item>(), capture: new AbortController(),
  };
  preparingMainPrompts.set(tabId, preparation);
  return preparation;
}

function discardUnsentItems(chat: ChatState, preparation: MainPromptPreparation): ChatState {
  // Object identity keeps a late rejection isolated from history replay and identical resends.
  if (!preparation.provisionalItems.size) return chat;
  const items = chat.items.filter(item => !preparation.provisionalItems.has(item));
  if (items.length === chat.items.length) return chat;
  const removedEnd = chat.syntheticInterruptedTurnEndId && !items.some(item => item.id === chat.syntheticInterruptedTurnEndId);
  return { ...chat, items, ...(removedEnd ? { interruptRequested: false, syntheticInterruptedTurnEndId: null } : {}) };
}

function finishPreparingPrompt(tabId: string, preparation: MainPromptPreparation) {
  if (preparingMainPrompts.get(tabId) !== preparation) return;
  preparingMainPrompts.delete(tabId);
  useApp.setState(s => withTab(s, tabId, tab => ({ ...tab, sending: undefined })));
}

async function sendPreparedPrompt(
  tab: TabState,
  text: string,
  images: ImagePayload[],
  preparation: MainPromptPreparation,
  queued: boolean,
  scheduleRuntime?: ScheduleRuntime,
): Promise<boolean> {
  const { id: tabId, harness } = tab;
  const current = () => useApp.getState().tabs[tabId];
  const sendOnce = async () => {
    if (scheduleRuntime) checkSchedulePermissions(scheduleRuntime, current());
    preparation.dispatched = true;
    try {
      if (isAcp(harness)) await bridge.acpPrompt(tabId, text, images);
      else await bridge.sendUserMessage(tabId, text, images);
    } catch (error) {
      flushEvents();
      // Use only explicit pre-write failures of the prompt itself to undo a cancellation.
      const code = (error as { code?: string })?.code;
      if (code === "not_running" || code === "auth_stale") {
        preparation.dispatched = false;
        if (preparation.cancelled) {
          preparation.capture.abort();
          useApp.setState(s => withTab(s, tabId, t => ({ ...t, chat: discardUnsentItems(t.chat, preparation) })));
        }
      }
      if (preparingMainPrompts.get(tabId) === preparation) throw error;
    }
  };
  flushEvents();
  if (preparation.cancelled || cancelBeforeSend(tabId)) return false;
  try {
    try {
      await sendOnce();
      return true;
    } catch (error) {
      if (preparation.cancelled) return false;
      const code = (error as { code?: string })?.code;
      // These failures occur before writing the prompt. Never replay a timeout,
      // an ambiguous write failure, or a request already accepted by the agent.
      const staleProcess = code === "not_running" && tab.live && tab.chat.sessionId &&
        !tab.authStale && !mainStarting.has(tabId) && hasCapability(harness, "session.resume");
      if (code !== "auth_stale" && !staleProcess) throw error;
    }
    if (!current() || current().chat.interruptRequested) return false;
    useApp.setState(s => withTab(s, tabId, t => ({
      ...t, live: false, sending: "reconnecting", authStale: false, lastQuotaOrAuthError: false,
      chat: { ...t.chat, status: "starting" },
    })));
    await stopMainProcessAndWait(tabId, harness);
    if (preparation.cancelled) return false;
    flushEvents();
    const restarted = await startLiveProcess(tabId, undefined, { resumeWithoutReplay: true, scheduleRuntime });
    flushEvents();
    if (preparation.cancelled || !restarted || !current()?.live || current().chat.interruptRequested) return false;
    useApp.setState(s => withTab(s, tabId, t => ({
      ...t, lastError: false,
      task: { ...startTask(t, Date.now()), routerJob: t.task?.routerJob, scheduleRunId: t.task?.scheduleRunId },
      chat: { ...t.chat, status: "running", retried: true },
    })));
    await sendOnce();
    return true;
  } catch (error) {
    if (preparation.cancelled) return false;
    flushEvents();
    const latest = current();
    if (!latest || (latest.task?.paused && !latest.lastError)) return false;
    const code = (error as { code?: string })?.code;
    const disconnected = code === "not_running";
    const reason = disconnected ? msg("会话未就绪，请重新发送") : errorText(error);
    if (!latest.lastError) {
      failTask(tabId, reason, code === "io");
      notice(tabId, code === "io" ? msg("发送结果未确认，请检查会话后再决定是否重发。{error}", { error: reason })
        : queued ? msg("排队消息未发出：{error}", { error: reason })
        : msg("消息未发出：{error}", { error: reason }));
    }
    if (disconnected) {
      mainStarting.delete(tabId);
      useApp.setState(s => withTab(s, tabId, t => ({ ...t, live: false })));
    }
    dispatchLocal(tabId, { kind: "local_interrupt", active: false });
    dispatchLocal(tabId, { kind: "local_status", status: "idle" });
    return false;
  }
}

async function startLiveProcess(
  tabId: string,
  onBeforeStart?: (cwd: string) => void,
  options?: { resumeWithoutReplay?: boolean; scheduleRuntime?: ScheduleRuntime },
): Promise<boolean> {
  const previousStop = mainStopsInFlight.get(tabId);
  const previousStart = mainStartsInFlight.get(tabId);
  const launch = { cancelled: false, promise: Promise.resolve(false) };
  launch.promise = (async () => {
    try {
      if (previousStop) await previousStop.catch(async () => {
        const tab = useApp.getState().tabs[tabId];
        if (tab) await stopMainProcessAndWait(tabId, tab.harness);
        if (mainStopsInFlight.get(tabId) === previousStop) {
          mainStopsInFlight.delete(tabId);
          notifyScheduleWake();
        }
        flushEvents();
      });
      if (previousStart) await previousStart.promise;
      if (launch.cancelled || !useApp.getState().tabs[tabId]) return false;
      cancelledMainProcesses.delete(tabId);
      const started = await launchLiveProcess(tabId, launch, onBeforeStart, options);
      if (!started && !launch.cancelled) {
        useApp.setState((s) => withTab(s, tabId, (t) => (t.restoring ? { ...t, restoring: false } : t)));
        dispatchLocal(tabId, { kind: "local_status", status: "idle" });
      }
      return started;
    } catch (error) {
      if (!launch.cancelled) {
        useApp.setState((s) => withTab(s, tabId, (t) => (t.restoring ? { ...t, restoring: false } : t)));
        dispatchLocal(tabId, { kind: "local_status", status: "idle" });
        failTask(tabId, errorText(error));
        notice(tabId, msg("消息未发出：{error}", { error: errorText(error) }));
      }
      return false;
    } finally {
      if (mainStartsInFlight.get(tabId) === launch) {
        mainStartsInFlight.delete(tabId);
        notifyScheduleWake();
      }
    }
  })();
  mainStartsInFlight.set(tabId, launch);
  return launch.promise;
}

async function launchLiveProcess(
  tabId: string,
  launch: { cancelled: boolean },
  onBeforeStart?: (cwd: string) => void,
  options?: { resumeWithoutReplay?: boolean; scheduleRuntime?: ScheduleRuntime },
): Promise<boolean> {
  const pendingRecycle = authRecycleInFlight.get(tabId);
  if (pendingRecycle) await pendingRecycle;
  if (launch.cancelled) return false;
  const state = useApp.getState();
  const tab = state.tabs[tabId];
  if (!tab) return false;
  if (options?.scheduleRuntime) checkSchedulePermissions(options.scheduleRuntime, tab);
  if (isPluginId(tab.harness) && (!canLaunchTab(state, tab) || (tab.chat.sessionId && !hasCapability(tab.harness, "session.resume")))) {
    const message = acpMissingReason(state, tab.harness) ?? msg("此插件不支持恢复会话，请新建对话");
    failTask(tabId, message);
    notice(tabId, message, "warn");
    return false;
  }
  if (routerPath(tab.cwd)) {
    failTask(tabId,msg("Router 工作区仅供全局任务使用"));
    return false;
  }
  const limit = state.settings.maxLiveProcesses;
  const needed = Math.max(0,liveTabs(state).length + 1 - limit);
  const idle = needed ? reclaimable(state,tabId).slice(0,needed) : [];
  if (idle.length < needed) {
    failTask(tabId,msg("已达到 {limit} 个会话的运行上限", { limit }));
    notice(tabId,msg("已达到 {limit} 个主会话的运行上限，可在全局任务设置中调整", { limit }));
    return false;
  }
  // Reserve the slot before awaiting process termination. Concurrent sends see the reservation.
  for (const t of idle) {
    dispatchLocal(t.id, { kind: "local_status", status: "exited" });
    useApp.setState(s=>withTab(s,t.id,x=>({...x,live:false})));
  }
  const skipReplay =
    isAcp(tab.harness) &&
    Boolean(tab.chat.sessionId) &&
    (Boolean(options?.resumeWithoutReplay) || (tab.chat.items.length > 0 && !tab.task?.restored));
  if (isAcp(tab.harness) && tab.chat.sessionId && !skipReplay) {
    dispatchLocal(tabId, { kind: "local_acp_replay" });
  }
  if (!isAcp(tab.harness)) dispatchLocal(tabId, { kind: "local_mode", mode: tab.mode });
  dispatchLocal(tabId, { kind: "local_interrupt", active: false });
  dispatchLocal(tabId, { kind: "local_status", status: "starting" });
  mainStarting.add(tabId);
  useApp.setState((s) =>
    withTab(s, tabId, (t) => ({
      ...t,
      live: true,
      authStale: false,
      lastQuotaOrAuthError: false,
    })),
  );
  try {
    if (idle.length) await Promise.all(idle.map(t=>bridge.stopSession(t.id)));
    if (launch.cancelled || !useApp.getState().tabs[tabId]?.live) return false;
    onBeforeStart?.(tab.cwd);
    if (isAcp(tab.harness)) {
      const catalog = getHarnessCatalogEntry(useApp.getState().harnessCatalog, tab.harness, tab.cwd);
      const catalogOptions = resolveEffectiveAcpOptions({
        harness: tab.harness,
        live: false,
        catalogConfigOptions: catalog?.configOptions,
        modelCapabilities: catalog?.modelCapabilities,
        defaults: useApp.getState().acpDefaults[tab.harness],
        defaultMode: catalog?.defaultMode,
      }).options;
      const previousOptions = tab.chat.sessionId ? tab.chat.acp?.configOptions : undefined;
      const previousModel = findAcpConfigOption(previousOptions, "model");
      const previousThought = findAcpConfigOption(previousOptions, "thought_level");
      const modelOpt = previousModel ?? findAcpConfigOption(catalogOptions, "model");
      const modeOpt = findAcpConfigOption(previousOptions, "mode") ?? findAcpConfigOption(catalogOptions, "mode");
      const selectedModel = tab.acpConfig[modelOpt?.id ?? "model"] ?? modelOpt?.currentValue;
      const modelChoice = modelOpt?.options.find((o) => o.value === selectedModel);
      const supportedLevels = previousModel?.currentValue === selectedModel && previousThought?.options.length
        ? previousThought.options.map((item) => item.value)
        : findModelThoughtLevels({
            modelValue: selectedModel,
            modelName: modelChoice?.name,
            modelCapabilities: catalog?.modelCapabilities,
            thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
          });
      const discovered = usesDiscoveredCatalog(tab.harness);
      const initialConfig = orderAcpInitialConfig(tab.acpConfig, discovered ? null : supportedLevels).filter(({ configId, value }) =>
        !discovered || (!isAcpThoughtConfigId(configId) && configId !== previousThought?.id) || supportedLevels?.includes(value),
      );
      const dangerouslySkipPermissions = tab.harness === "antigravity" &&
        (tab.acpConfig[modeOpt?.id ?? "mode"] ?? tab.acpConfig.mode) === ACP_TURBO_MODE;
      useApp.setState((s) =>
        withTab(s, tabId, (t) => ({ ...t, acpSkipPermissions: dangerouslySkipPermissions })),
      );
      await bridge.acpStart({
        tabId,
        harness: tab.harness,
        cwd: tab.cwd,
        resumeSessionId: tab.chat.sessionId ? nativeSessionId(tab.harness, tab.chat.sessionId) : null,
        ...(skipReplay ? { resumeWithoutReplay: true } : {}),
        ...(dangerouslySkipPermissions ? { dangerouslySkipPermissions: true } : {}),
        initialConfig,
      });
    } else await bridge.startSession({
      tabId,
      cwd: tab.cwd,
      model: tab.model === "default" ? null : tab.model,
      effort: tab.effort,
      pinEffort: !!tab.effortTouched && !!tab.effort,
      fastMode: tab.fastModeTouched ? Boolean(tab.fastMode) : (tab.fastMode ? true : null),
      mode: tab.mode,
      resumeSessionId: tab.chat.sessionId ?? null,
      forwardSubagentText: true,
      promptSuggestions: state.settings.promptSuggestions,
      sessionName: tab.title,
    });
    return !launch.cancelled;
  } catch (error) {
    if (launch.cancelled) return false;
    mainStarting.delete(tabId);
    restoreInjectedPromptsToQueue(tabId);
    useApp.setState((s) => withTab(s, tabId, (t) => {
      if (!isAcp(t.harness) || !t.chat.acp?.replay) return { ...t, live: false, restoring: false };
      const { replay: _replay, ...acp } = t.chat.acp;
      return { ...t, live: false, restoring: false, chat: { ...t.chat, acp } };
    }));
    dispatchLocal(tabId, { kind: "local_interrupt", active: false });
    dispatchLocal(tabId, { kind: "local_status", status: "idle" });
    failTask(tabId,isAcp(tab.harness) ? errorText(error) : startFailureText(error));
    notice(tabId, isAcp(tab.harness)
      ? ((error as { code?: string })?.code === "harness_missing" ? errorText(error) : msg("无法启动 {value}：{error}", { value: harnessLabel(tab.harness), error: errorText(error) }))
      : startFailureText(error));
    return false;
  }
}

function startFailureText(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === "gate_closed") return msg("Guard 闸门关闭，未启动 Claude：{error}", { error: errorText(error) });
  if (code === "guard_unreachable") return msg("ClaudeGuard 不可用，未启动 Claude：{error}", { error: errorText(error) });
  if (code === "claude_not_found") return errorText(error);
  return msg("无法启动 Claude：{error}", { error: errorText(error) });
}

function rememberProject(list: string[], cwd: string): string[] {
  const next = [cwd, ...list.filter((item) => item !== cwd)].slice(0, 8);
  saveRecentProjects(next);
  return next;
}

async function sendQueuedPrompt(
  tabId: string,
  prompt: string,
  restoreOnBusy = false,
  operation?: string | null,
  images?: UserImage[],
  attachments?: AttachmentItem[],
  options?: { scheduleRunId?: string; scheduleRuntime: ScheduleRuntime },
): Promise<boolean> {
  // A failed scheduled delivery belongs to its run, never to the ordinary queue.
  const restoreOnFailure = !options?.scheduleRuntime;
  const initialAttachments =
    attachments !== undefined
      ? normalizeAttachments([], attachments)
      : images && images.length > 0
        ? imagesToAttachments(images)
        : [];
  const initialImgs = attachments !== undefined ? attachmentsToUserImages(initialAttachments) : (images ?? []);
  const restorePrompt = (userItemId?: string) => {
    useApp.setState((current) =>
      withTab(current, tabId, (t) => {
        const nextQueuedImages =
          initialImgs.length > 0 || t.task?.queuedImages
            ? [initialImgs, ...(t.task?.queuedImages ?? t.queuedPrompts.map(() => []))]
            : undefined;
        const nextQueuedAttachments =
          initialAttachments.length > 0 || t.task?.queuedAttachments
            ? [
                initialAttachments,
                ...(t.task?.queuedAttachments ??
                  t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
              ]
            : undefined;
        return {
          ...t,
          chat: removeUnsentUser(t.chat, userItemId),
          queueHold: t.task?.deliveryUncertain ? "uncertain" : t.queueHold,
          queuedPrompts: [prompt, ...t.queuedPrompts],
          ...(operation || t.task?.routerQueue || nextQueuedImages || nextQueuedAttachments
            ? {
                task: {
                  ...t.task,
                  ...(operation || t.task?.routerQueue
                    ? { routerQueue: [operation ?? null, ...(t.task?.routerQueue ?? [])] }
                    : {}),
                  ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
                  ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
                },
              }
            : {}),
        };
      }, 0),
    );
  };
  const dropUnsentUser = (userItemId?: string) => {
    if (!userItemId) return;
    useApp.setState((current) =>
      withTab(current, tabId, (t) => ({
        ...t,
        chat: removeUnsentUser(t.chat, userItemId),
      })),
    );
  };
  if (useApp.getState().tabs[tabId]?.task?.restored && !await restoreHistory(tabId)) {
    if (restoreOnBusy && restoreOnFailure) restorePrompt();
    return false;
  }
  const state = useApp.getState();
  const tab = state.tabs[tabId];
  if (!tab) return false;
  if (options?.scheduleRuntime) checkSchedulePermissions(options.scheduleRuntime, tab);
  const serialized = serializeQueuedPrompt(prompt, attachments, images, tab.cwd);
  const imgs = serialized.localImages;
  const resolvedAttachments = serialized.attachments;
  const trimmedPrompt = prompt.trim();
  if (isAcp(tab.harness) && (
    /^\/(?:btw|rewind|fork)(?:\s|$)/i.test(trimmedPrompt) ||
    (/^\/usage(?:\s|$)/i.test(trimmedPrompt) &&
      !(trimmedPrompt.toLowerCase() === "/usage" && supportsUsage(tab.harness, tab.chat.acp?.commands))) ||
    (trimmedPrompt === "/compact" && !supportsCompact(tab.harness, tab.chat.acp?.commands))
  )) {
    if (restoreOnFailure) restorePrompt();
    failTask(tabId,msg("请在原会话使用 Helm 界面操作此功能"));
    notice(tabId, msg("请使用 Helm 界面操作此功能"), "warn");
    return false;
  }
  if (rejectsImages(tab) && serialized.images.length > 0) {
    if (restoreOnFailure) restorePrompt();
    failTask(tabId, msg("此运行环境不支持图片"));
    notice(tabId, msg("此运行环境不支持图片"), "warn");
    return false;
  }
  if (
    !hasCapability(tab.harness, "chat.files") &&
    resolvedAttachments.some((att) => att.kind !== "image")
  ) {
    if (restoreOnFailure) restorePrompt();
    failTask(tabId, msg("此运行环境不支持文件引用"));
    notice(tabId, msg("此运行环境不支持文件引用"), "warn");
    return false;
  }
  if (
    !canLaunchTab(state, tab) ||
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.chat.pending.length > 0 ||
    tab.injectedPrompts.length > 0
  ) {
    if (restoreOnBusy && restoreOnFailure) restorePrompt();
    return false;
  }

  const displayPrompt = serialized.displayText || formatQueuedAttachmentSummary(resolvedAttachments);
  const preparation = prepareMainPrompt(tabId, () => {
    if (restoreOnFailure) restorePrompt();
  });
  try {
    useApp.setState(s => withTab(s,tabId,t=>({...t,lastError:false,restoring:false,sending:"waiting",task:{...startTask(t,Date.now()),routerJob:operation ?? undefined, scheduleRunId: options?.scheduleRunId},
      chat: { ...t.chat, status: "starting" },
    })));
    let prefetchedCapture: Promise<WorkspaceTreeCapture | null> | undefined;
    if (tab.live && (tab.authStale || tab.lastQuotaOrAuthError)) {
      await ensureFreshAuthBeforeSend(tabId);
    }
    if (preparation.cancelled) return true;
    if (!useApp.getState().tabs[tabId]?.live) {
      useApp.setState((current) => withTab(current, tabId, (t) => ({ ...t, startingPrompt: displayPrompt })));
      const started = await startLiveProcess(tabId, (cwd) => {
        prefetchedCapture = prefetchTurnCapture(cwd);
      }, { scheduleRuntime: options?.scheduleRuntime });
      if (preparation.cancelled) return true;
      if (!started || useApp.getState().tabs[tabId]?.chat.interruptRequested) {
        useApp.setState((current) =>
          withTab(current, tabId, (t) => ({
            ...t,
            startingPrompt: null,
          })),
        );
        if (restoreOnFailure) restorePrompt();
        return true;
      }
    }
    flushEvents();
    if (!useApp.getState().tabs[tabId]?.live) {
      if (restoreOnFailure) restorePrompt();
      return true;
    }
    const now = Date.now();
    useApp.setState((current) =>
      withTab(current, tabId, (t) => ({
        ...t,
        startingPrompt: null,
        lastActiveAt: now,
        updatedAt: now,
        lastError: false,
        chat: reduceChat(
          t.chat,
          {
            kind: "local_user",
            text: serialized.displayText,
            images: imgs,
            ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
            timestamp: now,
          },
          now,
        ),
      })),
    );
    const userItem = useApp.getState().tabs[tabId]?.chat.items.at(-1);
    if (userItem?.kind === "user") preparation.provisionalItems.add(userItem);
    await triggerTurnStartCapture(tabId, displayPrompt, undefined, prefetchedCapture);
    if (preparation.cancelled) return true;
    if (!await sendPreparedPrompt(tab, serialized.text, operation ? serialized.images : imgs, preparation, true, options?.scheduleRuntime) && !preparation.cancelled) {
      if (restoreOnFailure) restorePrompt(userItem?.id);
      else dropUnsentUser(userItem?.id);
    }
    return true;
  } finally {
    finishPreparingPrompt(tabId, preparation);
  }
}

function cancelBeforeSend(tabId:string) {
  const tab=useApp.getState().tabs[tabId];
  if (!tab || !tab.live || tab.chat.status!=="running") return true;
  if (!tab.chat.interruptRequested) return false;
  dispatchLocal(tabId,{kind:"local_status",status:"idle"});
  dispatchLocal(tabId,{kind:"local_interrupt",active:false});
  return true;
}

const replies = new WeakSet<object>();

async function sendQueuedSideChatPrompt(
  mainId: string,
  threadId: string,
  prompt: string,
  restoreOnBusy = false,
  images?: UserImage[],
  attachments?: AttachmentItem[],
): Promise<boolean> {
  const initialAttachments =
    attachments !== undefined
      ? normalizeAttachments([], attachments)
      : images && images.length > 0
        ? imagesToAttachments(images)
        : [];
  const initialImgs =
    attachments !== undefined ? attachmentsToUserImages(initialAttachments) : (images ?? []);
  const restorePrompt = () => {
    useApp.setState((current) =>
      withSideChatThread(current, mainId, threadId, (t) => {
        const prevQueue = t.queuedPrompts ?? [];
        const nextQueuedImages =
          initialImgs.length > 0 || t.queuedImages
            ? [initialImgs, ...(t.queuedImages ?? prevQueue.map(() => []))]
            : undefined;
        const nextQueuedAttachments =
          initialAttachments.length > 0 || t.queuedAttachments
            ? [
                initialAttachments,
                ...(t.queuedAttachments ??
                  prevQueue.map((_, i) => resolveSideQueuedItemAttachments(t, i))),
              ]
            : undefined;
        return {
          ...t,
          queuedPrompts: [prompt, ...prevQueue],
          ...(nextQueuedImages ? { queuedImages: nextQueuedImages } : {}),
          ...(nextQueuedAttachments ? { queuedAttachments: nextQueuedAttachments } : {}),
        };
      }, 0),
    );
  };
  const state = useApp.getState();
  const mainTab = state.tabs[mainId];
  const thread = state.sideChats[mainId]?.threads.find((t) => t.id === threadId);
  if (!mainTab || !thread || thread.chat.harness !== mainTab.harness) return false;

  const serialized = serializeQueuedPrompt(prompt, attachments, images, mainTab.cwd);
  const resolvedAttachments = serialized.attachments;
  const trimmedPrompt = prompt.trim();
  if (isAcp(mainTab.harness) && /^\/(?:btw|usage|rewind|fork|compact)(?:\s|$)/i.test(trimmedPrompt)) {
    restorePrompt();
    dispatchSideChatLocal(mainId, threadId, {
      kind: "local_notice",
      level: "warn",
      text: msg("请使用 Helm 界面操作此功能"),
    });
    return false;
  }
  if (rejectsSideChatImages(mainTab, thread) && serialized.images.length > 0) {
    restorePrompt();
    dispatchSideChatLocal(mainId, threadId, {
      kind: "local_notice",
      level: "warn",
      text: msg("此运行环境不支持图片"),
    });
    return false;
  }
  if (
    !hasCapability(mainTab.harness, "chat.files") &&
    resolvedAttachments.some((att) => att.kind !== "image")
  ) {
    restorePrompt();
    dispatchSideChatLocal(mainId, threadId, {
      kind: "local_notice",
      level: "warn",
      text: msg("此运行环境不支持文件引用"),
    });
    return false;
  }
  if (
    !canLaunchTab(state, mainTab) ||
    thread.switchingPermission ||
    thread.chat.status === "running" ||
    thread.chat.status === "starting" ||
    thread.chat.pending.length > 0 ||
    (thread.injectedPrompts?.length ?? 0) > 0
  ) {
    if (restoreOnBusy) restorePrompt();
    return false;
  }

  await useApp.getState().sendSideChat(serialized.text, mainId, threadId, {
    displayText: serialized.displayText,
    images: serialized.images,
    localImages: serialized.localImages,
    attachments: resolvedAttachments,
    fromQueue: {
      prompt,
      images: initialImgs,
      attachments: initialAttachments,
      restoreOnFailure: true,
    },
  });
  return true;
}

function failTask(id: string, error: string, deliveryUncertain = false) {
  useApp.setState(s => withTab(s, id, t => ({
    ...t, lastError: true, task: { ...failure(t, error, Date.now()), deliveryUncertain },
  })));
}

// Restoring the task list alone must never start an agent or send a prompt.
const loadingHistory = new Map<string,Promise<boolean>>();
function restoreHistory(id:string, source?: SessionSummary): Promise<boolean> {
  const tab = useApp.getState().tabs[id];
  if (!tab?.task?.restored || !tab.chat.sessionId) return Promise.resolve(true);
  const pending = loadingHistory.get(id);
  if (pending) return pending;
  const load = async () => {
    useApp.setState((s) => withTab(s, id, (t) => (t.restoring ? t : { ...t, restoring: true })));
    if (isAcp(tab.harness)) {
      if (!await startLiveProcess(id)) return false;
      if (useApp.getState().tabs[id]?.chat.status==="starting") {
        await new Promise<void>(resolve=>{
          const done=()=>{clearTimeout(timeout);unsubscribe();resolve()};
          // Allow the backend to report its own startup timeout first.
          const timeout=setTimeout(done,95_000);
          const unsubscribe=useApp.subscribe(s=>{if(s.tabs[id]?.chat.status!=="starting") done()});
        });
      }
      const ready=useApp.getState().tabs[id];
      if (!ready?.live || ready.chat.acp?.replay || ready.chat.status!=="idle" || ready.task?.failedAt!==tab.task?.failedAt) return false;
    } else {
      if (!source && !useApp.getState().booted) await useApp.getState().refreshSessions();
      const summary = source ?? useApp.getState().sessions.find(s=>s.id===tab.chat.sessionId && s.harness===tab.harness);
      if (!summary) throw new Error(msg("找不到原会话记录，无法加载历史"));
      const loaded = await bridge.loadSession(summary.path);
      if (loaded.sessionId!==tab.chat.sessionId) throw new Error(msg("原会话与记录不匹配"));
      const current = useApp.getState().tabs[id];
      if (!current || current.live || current.chat.sessionId !== loaded.sessionId) return false;
      const cwd = loaded.cwd || current.cwd;
      if (current.cwd && cwd !== current.cwd) throw new Error(msg("原会话与记录不匹配"));
      const chat = reduceChat(current.chat, { kind: "local_history", ...loaded, cwd }, Date.now());
      useApp.setState(s => withTab(s, id, t => ({
        ...t, cwd, projectName: projectNameOf(cwd),
        chat: { ...chat, cliMode: t.mode === "bypass" ? "default" : t.mode },
      })));
      if (!current.cwd && cwd && useApp.getState().activeTabId === id) void useApp.getState().refreshExtensions(cwd);
      void useApp.getState().syncTabSubagents(id);
    }
    useApp.setState(s=>withTab(s,id,t=>({...t,restoring:false,task:{...t.task,restored:false}})));
    return true;
  };
  const promise = load().catch(error=>{
    useApp.getState().showToast(errorText(error),"error");
    return false;
  }).finally(() => {
    useApp.setState((s) => withTab(s, id, (t) => (t.restoring ? { ...t, restoring: false } : t)));
    loadingHistory.delete(id);
    notifyScheduleWake();
  });
  loadingHistory.set(id,promise);
  return promise;
}

useApp.subscribe((state, previous) => {
  if (state.tabs === previous.tabs && state.sideChats === previous.sideChats) return;
  reconcileQueueEdits((owner) => {
    const side = parseSideChatProcessId(owner);
    if (side) {
      const thread = state.sideChats[side.mainId]?.threads.find((item) => item.id === side.threadId);
      return thread && { prompts: thread.queuedPrompts ?? [], ids: thread.queuedIds };
    }
    const tab = state.tabs[owner];
    return tab && { prompts: tab.queuedPrompts, ids: tab.task?.queuedIds };
  });
});

useApp.subscribe((state, previous) => {
  if (!state.booted) return;
  const tab = activeCatalogTab(state);
  if (!hasCliCatalog(tab.harness) || !state.harnessStatuses[tab.harness]?.installed) return;
  const previousTab = activeCatalogTab(previous);
  if (previous.booted && tab.harness === previousTab.harness &&
    (!isWorkspaceCatalogHarness(tab.harness) || harnessCatalogCwd(tab.cwd) === harnessCatalogCwd(previousTab.cwd))) return;
  void state.refreshHarnessModels(tab.harness, false, tab.cwd);
});

useApp.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) {
    for (const id of restoredChatScrolls.keys()) {
      if (previous.tabs[id] && !state.tabs[id]) restoredChatScrolls.delete(id);
    }
  }
  const request = state.chatScrollRequest;
  if (request?.search && (state.activeTabId !== request.tabId || state.tasksOpen)) {
    state.clearChatScrollRequest(request.seq);
  }
});

function sameSideQueues(state: AppState, previous: AppState) {
  if (state.sideChats === previous.sideChats) return true;
  const panels = Object.entries(state.sideChats);
  return panels.length === Object.keys(previous.sideChats).length && panels.every(([id, panel]) => {
    const prev = previous.sideChats[id];
    return prev === panel || (prev?.threads.length === panel.threads.length && panel.threads.every((thread, i) => {
      const old = prev.threads[i];
      return old === thread || (thread.id === old.id && thread.title === old.title &&
        thread.injectedPrompts === old.injectedPrompts && thread.queuedPrompts === old.queuedPrompts &&
        thread.queueHold === old.queueHold &&
        thread.queuedAttachments === old.queuedAttachments && thread.queuedImages === old.queuedImages);
    }));
  });
}

let lastSnapshot = "";
useApp.subscribe((state,previous)=>{
  const sameSide = sameSideQueues(state, previous);
  if (state.tabs === previous.tabs && sameSide) return;
  const tabs = Object.values(state.tabs);
  if (sameSide && tabs.length === Object.keys(previous.tabs).length && tabs.every(tab=>{
    const prev = previous.tabs[tab.id];
    return tab === prev || (prev && tab.unread===prev.unread && tab.lastError===prev.lastError && tab.chat.interruptRequested===prev.chat.interruptRequested &&
      tab.injectedPrompts===prev.injectedPrompts && tab.queuedPrompts===prev.queuedPrompts && tab.queueHold===prev.queueHold &&
      tab.task?.queuedAttachments===prev.task?.queuedAttachments && tab.task?.queuedImages===prev.task?.queuedImages &&
      tab.task?.completed===prev.task?.completed &&
      tab.task?.failedAt===prev.task?.failedAt && tab.task?.started===prev.task?.started &&
      tab.chat.sessionId===prev.chat.sessionId && tab.title===prev.title && groupOf(tab)===groupOf(prev));
  })) return;
  const value = JSON.stringify(tabs.map(tab => snapshot(tab, state.sideChats[tab.id]?.threads)).filter(Boolean));
  if (typeof indexedDB !== "undefined") {
    void saveQueueImages(queueImages(previous), queueImages(state)).catch(() => {
      state.showToast(msg("队列图片保存失败，重启后需要重新添加"), "warn");
    });
  }
  if (lastSnapshot === value) return;
  try {
    localStorage.setItem(TASK_STORAGE,value);
    lastSnapshot=value;
  } catch {
    state.showToast(msg("任务状态保存失败，请检查本地存储空间"),"error");
  }
});

// --- Draft autosave & workspace session restore (Wave 3C Phase B) ---
let suppressWorkspaceSave = false;
let suppressDraftSave = false;
let skipWelcomeDraftClear = false;

const mainDraftSaver = createDebouncedSaver(300);
const sideDraftSaver = createDebouncedSaver(300);
const workspaceSaver = createDebouncedSaver(300);

const pendingMainDraftWrites = new Map<
  string,
  { draft: string; segments: DraftSegment[]; attachments: AttachmentItem[] }
>();
const pendingSideDraftWrites = new Map<
  string,
  { sessionKey: string; threadId: string; draft: string; quotes: SideChatQuote[] }
>();

function tabHasDraftContent(tab: Pick<TabState, "draft" | "segments" | "attachments" | "images">): boolean {
  return (
    (tab.draft?.length ?? 0) > 0 ||
    (tab.segments?.length ?? 0) > 0 ||
    (tab.attachments?.length ?? 0) > 0 ||
    (tab.images?.length ?? 0) > 0
  );
}

function mainDraftKeyOf(tab: Pick<TabState, "harness" | "cwd" | "chat" | "remote">): string | null {
  if (tab.chat.sessionId) return draftSessionKey(tab.harness, tab.chat.sessionId, tab.remote);
  return tab.cwd ? draftWelcomeKey(tab.cwd, tab.remote) : null;
}

function sideSessionKeyOf(tab: Pick<TabState, "harness" | "chat" | "remote"> | undefined): string | null {
  return tab?.chat.sessionId ? draftSessionKey(tab.harness, tab.chat.sessionId, tab.remote) : null;
}

function workbenchTabKeyOf(rt: RightWorkbenchTab): string {
  if (rt.kind === "files" && rt.fileRevealRequest?.path) {
    return `files:${rt.fileRevealRequest.path}`;
  }
  if (rt.kind === "side_chat" && rt.threadId) {
    return `side_chat:${rt.threadId}`;
  }
  return rt.kind;
}

function flushPendingMainDraftWrites(): void {
  if (pendingMainDraftWrites.size === 0) return;
  const entries = Array.from(pendingMainDraftWrites.entries());
  pendingMainDraftWrites.clear();
  for (const [key, payload] of entries) {
    saveMainDraft(key, payload);
  }
}

function queueMainDraftWrite(
  key: string,
  payload: { draft: string; segments: DraftSegment[]; attachments: AttachmentItem[] },
): void {
  pendingMainDraftWrites.set(key, payload);
  mainDraftSaver.schedule(flushPendingMainDraftWrites);
}

function clearMainDraftNow(key: string): void {
  pendingMainDraftWrites.delete(key);
  clearMainDraft(key);
}

function flushPendingSideDraftWrites(): void {
  if (pendingSideDraftWrites.size === 0) return;
  const entries = Array.from(pendingSideDraftWrites.values());
  pendingSideDraftWrites.clear();
  for (const entry of entries) {
    saveSideChatDraft(entry.sessionKey, entry.threadId, {
      draft: entry.draft,
      quotes: entry.quotes,
    });
  }
}

function queueSideDraftWrite(
  sessionKey: string,
  threadId: string,
  draft: string,
  quotes: SideChatQuote[],
): void {
  const mapKey = sideChatDraftKey(sessionKey, threadId);
  pendingSideDraftWrites.set(mapKey, { sessionKey, threadId, draft, quotes });
  sideDraftSaver.schedule(flushPendingSideDraftWrites);
}

function clearSideDraftNow(sessionKey: string, threadId: string): void {
  pendingSideDraftWrites.delete(sideChatDraftKey(sessionKey, threadId));
  clearSideChatDraft(sessionKey, threadId);
}

function buildFileTabsSnapshot(rightPanel: RightPanelState | undefined): PersistedOpenFileTab[] {
  if (!rightPanel) return [];
  const tabs = rightPanel.tabs.filter((rt) => rt.kind === "files").flatMap(snapshotFiles);
  return filterRestorableFileTabs(tabs);
}

function persistWorkspaceSnapshotNow(): void {
  if (suppressWorkspaceSave) return;
  const state = useApp.getState();
  const now = Date.now();
  const openTabs: PersistedSessionRef[] = [];
  for (const tab of Object.values(state.tabs)) {
    if (!tab.chat.sessionId || !tab.cwd || routerPath(tab.cwd)) continue;
    openTabs.push({
      harness: tab.harness,
      sessionId: tab.chat.sessionId,
      cwd: tab.cwd,
      ...(tab.title ? { title: tab.title } : {}),
    });
  }

  const existing = loadWorkspaceState({ now });
  const sessions = { ...existing.sessions };
  for (const tab of Object.values(state.tabs)) {
    if (!tab.chat.sessionId || !tab.cwd || routerPath(tab.cwd)) continue;
    const sKey = draftSessionKey(tab.harness, tab.chat.sessionId);
    const rp = state.rightPanels[tab.id];
    const scroll = chatScrollSnapshots.get(tab.id)?.() ?? restoredChatScrolls.get(tab.id);
    if (!rp && !scroll) continue;
    const activeRt = rp?.tabs.find((t) => t.id === rp.activeId);
    const fileTabs = buildFileTabsSnapshot(rp);
    const prevSession = sessions[sKey];
    sessions[sKey] = {
      rightPanelOpen: rp ? rp.open : (prevSession?.rightPanelOpen ?? false),
      rightPanelWidth: state.workspace.rightPanelWidth,
      ...(activeRt
        ? { activeWorkbenchTabKey: workbenchTabKeyOf(activeRt) }
        : prevSession?.activeWorkbenchTabKey
          ? { activeWorkbenchTabKey: prevSession.activeWorkbenchTabKey }
          : {}),
      fileTabs: rp ? fileTabs : (prevSession?.fileTabs ?? []),
      ...(scroll
        ? { chatScrollTop: scroll.scrollTop, chatAtBottom: scroll.atBottom, chatAnchor: scroll.chatAnchor }
        : prevSession?.chatScrollTop !== undefined
          ? { chatScrollTop: prevSession.chatScrollTop, chatAtBottom: prevSession.chatAtBottom, chatAnchor: prevSession.chatAnchor }
          : {}),
      updatedAtMs: now,
    };
  }

  const activeTab = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
  const activeSession =
    activeTab?.chat.sessionId && activeTab.cwd && !routerPath(activeTab.cwd)
      ? {
          harness: activeTab.harness,
          sessionId: activeTab.chat.sessionId,
          cwd: activeTab.cwd,
          ...(activeTab.title ? { title: activeTab.title } : {}),
        }
      : undefined;
  const welcomeCwd = !activeSession
    ? (activeTab?.cwd && !routerPath(activeTab.cwd)
        ? activeTab.cwd
        : state.welcomeTab.cwd || undefined)
    : undefined;

  saveWorkspaceState(
    {
      version: 1,
      ...(activeSession ? { activeSession } : {}),
      ...(welcomeCwd ? { welcomeCwd } : {}),
      openTabs,
      sessions,
      updatedAtMs: now,
    },
    { now },
  );
}

function scheduleWorkspaceSave(): void {
  if (suppressWorkspaceSave) return;
  workspaceSaver.schedule(persistWorkspaceSnapshotNow);
}

export function notifyWorkspaceChatScrollChanged(tabId: string): void {
  if (suppressWorkspaceSave) return;
  if (!useApp.getState().tabs[tabId]?.chat.sessionId) return;
  scheduleWorkspaceSave();
}

export function notifyWorkspaceFileScrollChanged(tabId: string): void {
  if (suppressWorkspaceSave) return;
  if (!useApp.getState().tabs[tabId]?.chat.sessionId) return;
  scheduleWorkspaceSave();
}

function rehydrateImageAttachments(
  tabId: string,
  attachments: readonly AttachmentItem[],
): void {
  if (typeof bridge?.readImageFile !== "function") return;
  for (const att of attachments) {
    if (att.kind !== "image" || !att.path || att.data) continue;
    const targetId = att.id;
    const targetPath = att.path;
    let readPromise: Promise<{ mediaType: string; data: string; name: string }>;
    try {
      readPromise = Promise.resolve(bridge.readImageFile(targetPath));
    } catch {
      continue;
    }
    void readPromise
      .then((img) => {
        if (!img?.data) throw new Error("empty image");
        suppressDraftSave = true;
        try {
          useApp.setState((state) => {
            const patch = (tab: TabState): TabState => {
              const idx = tab.attachments.findIndex((a) => a.id === targetId && !a.data);
              if (idx < 0) return tab;
              const nextAttachments = tab.attachments.slice();
              nextAttachments[idx] = {
                ...nextAttachments[idx],
                data: img.data,
                mediaType: img.mediaType || nextAttachments[idx].mediaType,
                name: img.name || nextAttachments[idx].name,
              };
              return {
                ...tab,
                attachments: nextAttachments,
                images: attachmentsToUserImages(nextAttachments),
              };
            };
            if (tabId === WELCOME_TAB_ID) {
              const next = patch(state.welcomeTab);
              return next === state.welcomeTab ? state : { welcomeTab: next };
            }
            return withTab(state, tabId, patch);
          });
        } finally {
          suppressDraftSave = false;
        }
      })
      .catch(() => {
        // File no longer exists on disk — drop the missing image and its dangling mention chip.
        suppressDraftSave = true;
        try {
          useApp.setState((state) => {
            const patch = (tab: TabState): TabState => {
              if (!tab.attachments.some((a) => a.id === targetId)) return tab;
              const nextAttachments = tab.attachments.filter((a) => a.id !== targetId);
              const nextSegments = tab.segments.filter(
                (seg) => !(seg.type === "mention" && seg.attachmentId === targetId),
              );
              return {
                ...tab,
                attachments: nextAttachments,
                segments: nextSegments,
                images: attachmentsToUserImages(nextAttachments),
              };
            };
            if (tabId === WELCOME_TAB_ID) {
              const next = patch(state.welcomeTab);
              return next === state.welcomeTab ? state : { welcomeTab: next };
            }
            return withTab(state, tabId, patch);
          });
        } finally {
          suppressDraftSave = false;
        }
      });
  }
}

function hydrateTabDraftIfEmpty(tabId: string, key: string): boolean {
  const persisted = loadMainDraft(key);
  if (!persisted) return false;
  const state = useApp.getState();
  const target = tabId === WELCOME_TAB_ID ? state.welcomeTab : state.tabs[tabId];
  if (!target || tabHasDraftContent(target)) return false;

  const rehydrated = rehydratePersistedAttachments(persisted.attachments);
  suppressDraftSave = true;
  try {
    useApp.setState((curr) => {
      const apply = (tab: TabState): TabState =>
        tabHasDraftContent(tab)
          ? tab
          : {
              ...tab,
              draft: persisted.draft,
              segments: persisted.segments,
              attachments: rehydrated,
              images: [],
            };
      if (tabId === WELCOME_TAB_ID) {
        const next = apply(curr.welcomeTab);
        return next === curr.welcomeTab ? curr : { welcomeTab: next };
      }
      return withTab(curr, tabId, apply);
    });
  } finally {
    suppressDraftSave = false;
  }
  if (rehydrated.some((att) => att.kind === "image" && att.path && !att.data)) {
    rehydrateImageAttachments(tabId, rehydrated);
  }
  return true;
}

function restoreSessionWorkbenchAndSideDrafts(
  tabId: string,
  sessionKey: string,
  harness: HarnessId,
  cwd: string,
  options?: { applyWidth?: boolean },
): void {
  const savedSide = listSideChatDraftsForSession(sessionKey);
  const savedWs = loadSessionWorkspace(sessionKey);
  if (savedSide.length === 0 && !savedWs) return;

  if (!restoredChatScrolls.has(tabId) && savedWs && (savedWs.chatScrollTop !== undefined || savedWs.chatAtBottom !== undefined)) {
    seedRestoredChatScroll(tabId, {
      scrollTop: savedWs.chatScrollTop ?? 0,
      ...(savedWs.chatAnchor ? { chatAnchor: savedWs.chatAnchor } : {}),
      atBottom: savedWs.chatAtBottom ?? true,
    });
  }

  const previousDraftSave = suppressDraftSave;
  const previousWorkspaceSave = suppressWorkspaceSave;
  suppressDraftSave = true;
  suppressWorkspaceSave = true;
  try {
    const state = useApp.getState();
    const existingPanel = state.sideChats[tabId];
    const hasSideContent = Boolean(
      existingPanel &&
        existingPanel.threads.some(
          (t) =>
            t.chat.items.length > 0 ||
            hasSideChatThreadDraft(t) ||
            (t.queuedPrompts?.length ?? 0) > 0 ||
            (t.injectedPrompts?.length ?? 0) > 0,
        ),
    );
    const restoredThreads: SideChatThread[] =
      !hasSideContent && savedSide.length > 0
        ? savedSide.map(({ threadId, draft }, idx) => ({
            id: threadId,
            title: defaultSideChatTitle(idx + 1),
            live: false,
            draft: draft.draft,
            queuedPrompts: [],
            injectedPrompts: [],
            ...(draft.quotes.length > 0 ? { quotes: draft.quotes } : {}),
            chat: createChatState({ cwd, harness }),
          }))
        : [];

    const restorableFiles = savedWs ? filterRestorableFileTabs(savedWs.fileTabs) : [];
    const wantedKey = savedWs?.activeWorkbenchTabKey;
    const selected = restorableFiles.find((file) => `files:${file.path}` === wantedKey) ?? restorableFiles[0];
    const restoringQueue = existingPanel?.threads.some(t => t.queueHold) &&
      state.rightPanels[tabId]?.tabs.every(t => t.kind === "side_chat");
    const sideRightTabs = restoringQueue ? state.rightPanels[tabId].tabs : restoredThreads.map(rightTabForThread);
    const mergedTabs: RightWorkbenchTab[] = [...sideRightTabs];
    if (selected || wantedKey === "files") {
      mergedTabs.unshift({
        id: newRightTabId("files"),
        kind: "files",
        title: WORKBENCH_TAB_DEFAULTS.files.title,
        fileTabs: restorableFiles,
        fileRevealRequest: selected ? restoreFile(selected) : null,
      });
    }
    if (
      savedWs?.rightPanelOpen &&
      wantedKey === "review" &&
      !mergedTabs.some((rt) => rt.kind === "review")
    ) {
      const defaults = WORKBENCH_TAB_DEFAULTS.review;
      mergedTabs.push({
        id: newRightTabId(defaults.prefix),
        kind: "review",
        title: defaults.title,
      });
    }

    useApp.setState((curr) => {
      const patch: Partial<AppState> = {};
      if (restoredThreads.length > 0) {
        patch.sideChats = {
          ...curr.sideChats,
          [tabId]: {
            open: Boolean(savedWs?.rightPanelOpen),
            fullscreen: false,
            activeId: restoredThreads[0].id,
            threads: restoredThreads,
          },
        };
      }
      const existingRightPanel = curr.rightPanels[tabId];
      if (mergedTabs.length > 0 && (!existingRightPanel || restoringQueue)) {
        const matchedTab = wantedKey
          ? mergedTabs.find((rt) => workbenchTabKeyOf(rt) === wantedKey)
          : undefined;
        patch.rightPanels = {
          ...curr.rightPanels,
          [tabId]: {
            open: restoringQueue || Boolean(savedWs?.rightPanelOpen),
            fullscreen: false,
            fullscreenMainActive: false,
            activeId: (matchedTab ?? (restoringQueue ? sideRightTabs[0] : mergedTabs[0])).id,
            tabs: mergedTabs,
          },
        };
      } else if (existingRightPanel && sideRightTabs.length > 0) {
        const existingThreadIds = new Set(
          existingRightPanel.tabs
            .filter((rt) => rt.kind === "side_chat" && rt.threadId)
            .map((rt) => rt.threadId!),
        );
        const missingSideTabs = sideRightTabs.filter(
          (rt) => rt.threadId && !existingThreadIds.has(rt.threadId),
        );
        if (missingSideTabs.length > 0) {
          patch.rightPanels = {
            ...curr.rightPanels,
            [tabId]: {
              ...existingRightPanel,
              tabs: [...existingRightPanel.tabs, ...missingSideTabs],
            },
          };
        }
      }
      if (
        options?.applyWidth !== false &&
        savedWs?.rightPanelWidth !== undefined &&
        Number.isFinite(savedWs.rightPanelWidth) &&
        savedWs.rightPanelWidth >= 240 &&
        savedWs.rightPanelWidth <= 1600
      ) {
        patch.workspace = { ...curr.workspace, rightPanelWidth: savedWs.rightPanelWidth };
      }
      return patch;
    });
  } finally {
    suppressDraftSave = previousDraftSave;
    suppressWorkspaceSave = previousWorkspaceSave;
  }
}

export function resetAppPersistenceForTest(): void {
  mainDraftSaver.cancel();
  sideDraftSaver.cancel();
  workspaceSaver.cancel();
  pendingMainDraftWrites.clear();
  pendingSideDraftWrites.clear();
  restoredChatScrolls.clear();
  suppressWorkspaceSave = false;
  suppressDraftSave = false;
  skipWelcomeDraftClear = false;
}

export function flushAppPersistenceForTest(): void {
  flushPendingPersistence();
}

useApp.subscribe((state, previous) => {
  if (!suppressDraftSave) {
    // 1. Welcome tab draft persistence.
    if (
      state.welcomeTab.draft !== previous.welcomeTab.draft ||
      state.welcomeTab.segments !== previous.welcomeTab.segments ||
      state.welcomeTab.attachments !== previous.welcomeTab.attachments ||
      (state.welcomeTab.cwd !== previous.welcomeTab.cwd &&
        state.welcomeTab.cwd &&
        tabHasDraftContent(state.welcomeTab))
    ) {
      if (!skipWelcomeDraftClear && state.welcomeTab.cwd) {
        const wKey = draftWelcomeKey(state.welcomeTab.cwd);
        if (tabHasDraftContent(state.welcomeTab)) {
          queueMainDraftWrite(wKey, {
            draft: state.welcomeTab.draft,
            segments: state.welcomeTab.segments,
            attachments: state.welcomeTab.attachments,
          });
        } else if (tabHasDraftContent(previous.welcomeTab)) {
          clearMainDraftNow(wKey);
        }
      }
    }

    // 2. Main tab draft persistence & welcome -> session migration.
    if (state.tabs !== previous.tabs) {
      for (const tab of Object.values(state.tabs)) {
        const prev = previous.tabs[tab.id];
        if (tab === prev) continue;
        // Migrate welcome draft once a tab with draft content acquires its real sessionId.
        // Never steal an unrelated Welcome draft for the same cwd when this tab is empty
        // or when the Welcome composer itself holds active draft content.
        if (prev && !prev.chat.sessionId && tab.chat.sessionId && tab.cwd && tabHasDraftContent(tab)) {
          const fromKey = draftWelcomeKey(tab.cwd, tab.remote);
          const toKey = draftSessionKey(tab.harness, tab.chat.sessionId, tab.remote);
          flushPendingMainDraftWrites();
          if (state.welcomeTab.cwd === tab.cwd && tabHasDraftContent(state.welcomeTab)) {
            saveMainDraft(toKey, {
              draft: tab.draft ?? "",
              segments: tab.segments ?? [],
              attachments: tab.attachments ?? [],
            });
          } else {
            migrateMainDraft(fromKey, toKey);
          }
        }
        const draftChanged =
          !prev ||
          tab.draft !== prev.draft ||
          tab.segments !== prev.segments ||
          tab.attachments !== prev.attachments;
        if (!draftChanged) continue;
        const key = mainDraftKeyOf(tab);
        if (!key) continue;
        if (tabHasDraftContent(tab)) {
          queueMainDraftWrite(key, {
            draft: tab.draft ?? "",
            segments: tab.segments ?? [],
            attachments: tab.attachments ?? [],
          });
        } else if (prev && tabHasDraftContent(prev)) {
          clearMainDraftNow(key);
        }
      }
    }

    // 3. Side-chat draft & quote persistence.
    if (state.sideChats !== previous.sideChats) {
      for (const [tabId, panel] of Object.entries(state.sideChats)) {
        const prevPanel = previous.sideChats[tabId];
        if (panel === prevPanel) continue;
        const sKey = sideSessionKeyOf(state.tabs[tabId]);
        if (!sKey) continue;
        const prevById = new Map((prevPanel?.threads ?? []).map((t) => [t.id, t]));
        const nextIds = new Set(panel.threads.map((t) => t.id));
        for (const [oldId, oldThread] of prevById) {
          if (!nextIds.has(oldId) && (oldThread.draft.length > 0 || (oldThread.quotes?.length ?? 0) > 0)) {
            clearSideDraftNow(sKey, oldId);
          }
        }
        for (const thread of panel.threads) {
          const prevThread = prevById.get(thread.id);
          if (
            prevThread &&
            prevThread.draft === thread.draft &&
            prevThread.quotes === thread.quotes
          ) {
            continue;
          }
          const hasContent = thread.draft.length > 0 || (thread.quotes?.length ?? 0) > 0;
          if (hasContent) {
            queueSideDraftWrite(sKey, thread.id, thread.draft, thread.quotes ?? []);
          } else if (
            prevThread &&
            (prevThread.draft.length > 0 || (prevThread.quotes?.length ?? 0) > 0)
          ) {
            clearSideDraftNow(sKey, thread.id);
          }
        }
      }
    }
  }

  // 4. Workspace state persistence (active session, open tabs, right panel & width).
  if (
    !suppressWorkspaceSave &&
    (state.activeTabId !== previous.activeTabId ||
      state.welcomeTab.cwd !== previous.welcomeTab.cwd ||
      state.rightPanels !== previous.rightPanels ||
      state.workspace.rightPanelWidth !== previous.workspace.rightPanelWidth ||
      state.tabs !== previous.tabs)
  ) {
    const tabsMetaChanged =
      state.tabs !== previous.tabs &&
      (Object.keys(state.tabs).length !== Object.keys(previous.tabs).length ||
        Object.values(state.tabs).some((tab) => {
          const prev = previous.tabs[tab.id];
          return !prev || prev.chat.sessionId !== tab.chat.sessionId || prev.title !== tab.title || prev.cwd !== tab.cwd;
        }));
    if (
      state.activeTabId !== previous.activeTabId ||
      state.welcomeTab.cwd !== previous.welcomeTab.cwd ||
      state.rightPanels !== previous.rightPanels ||
      state.workspace.rightPanelWidth !== previous.workspace.rightPanelWidth ||
      tabsMetaChanged
    ) {
      scheduleWorkspaceSave();
    }
  }
});

function persistCompletion(change: CompletedTask | string) {
  void saveCompleted(change).catch(() => useApp.getState().showToast(msg("无法保存已完成任务记录"), "error"));
}

// Review only needs the session identity. No live tab or process is created.
export function completedReviewTab(row: CompletedTask): TabState {
  const { harness, cwd, title, sessionId, tabId } = row;
  return makeTab({
    id: tabId, harness, cwd, title,
    chat: createChatState({ harness, cwd, sessionId }),
  }, useApp.getState().settings);
}

// Router-created tabs go through the same restore, queue and Review paths as ordinary tabs.
// Preparing one never selects it or changes the user's draft, scroll position or workbench.
export function prepareWorker(ref:Reference, model?:string, effort?:string): TabState {
  const state = useApp.getState();
  const {cwd,harness,nativeId} = ref;
  if (!canRunWorker(state, harness)) throw new Error(msg("指定的 Agent 不可用，请检查其运行环境"));
  if (!cwd || routerPath(cwd)) throw new Error(msg("无效的业务工作区"));
  const current = ref.tabId ? state.tabs[ref.tabId] : undefined;
  const existing = current ?? (nativeId && Object.values(state.tabs).find(t=>t.harness===harness && t.chat.sessionId===nativeId));
  if (existing) {
    if (existing.cwd !== cwd || existing.harness !== harness || (nativeId && existing.chat.sessionId !== nativeId))
      throw new Error(msg("目标会话已变化，请重新选择"));
    return existing;
  }
  if (nativeId && !hasCapability(harness, "session.resume")) throw new Error(msg("此运行环境不支持恢复会话"));
  const matchedSummary = nativeId
    ? state.sessions.find(s=>s.harness===harness && s.id===nativeId && s.cwd===cwd)
    : undefined;
  if (nativeId && !matchedSummary)
    throw new Error(msg("目标会话已不存在"));
  if (!nativeId && ref.tabId) throw new Error(msg("原会话已关闭"));
  const tab = makeTab(
    {
      id:newTabId(), cwd, harness, title:ref.title,
      ...(matchedSummary ? { updatedAt: matchedSummary.modifiedAtMs ?? 0 } : {}),
    },
    state.settings,
    defaultNewChatModelAndEffort(state),
  );
  if (nativeId) {
    tab.chat = createChatState({harness,cwd,sessionId:nativeId});
    tab.task = {restored:true,paused:true};
    tab.acpConfig = harness==="codex" ? {mode:state.acpDefaults.codex?.mode ?? "review"} : {};
  } else if (model || effort) {
    if (isAcp(harness)) {
      const {modelKey,thoughtKey}=acpRouterConfigKeys(state,harness);
      if (model) tab.acpConfig[modelKey] = model;
      if (effort) tab.acpConfig[thoughtKey] = effort;
      else delete tab.acpConfig[thoughtKey];
    } else {
      if (model) { tab.model = model; tab.modelTouched = true; }
      tab.effort = effort ?? null;
      tab.effortTouched = !!effort;
    }
  }
  useApp.setState(s=>({tabs:{...s.tabs,[tab.id]:tab}}));
  return tab;
}

// Only requests authorized in this run may start when a slot opens. Saved queues require manual continuation.
const waitingWorkers = new Map<string,string>();
let draining = false;
async function drainWorkers() {
  if (draining) return;
  draining = true;
  try {
    for(const [id,op] of waitingWorkers) {
      const state = useApp.getState();
      const t = state.tabs[id];
      if (!t || t.queueHold || t.task?.routerQueue?.[0]!==op || t.chat.pending.length || t.chat.status==="running") {
        waitingWorkers.delete(id);
        const next=t?.task?.routerQueue?.[0];
        if(next && next!==op && !t.chat.pending.length && t.chat.status!=="running") waitingWorkers.set(id,next);
        continue;
      }
      if (!canReserve(state,id)) continue;
      waitingWorkers.delete(id);
      try {
        await state.continueQueue(id);
        if (useApp.getState().tabs[id]?.task?.routerQueue?.[0]===op) {
          updateJob(op,{status:"queued",result:msg("请在全局任务页继续发送")});
        }
      } catch(error) {
        updateJob(op,{status:"error",result:errorText(error),endedAt:Date.now()});
      }
    }
  } finally { draining = false; }
}

export function dispatchWorker(id:string, message:string, operation:string, images?: UserImage[]) {
  flushEvents();
  const state = useApp.getState();
  const tab = state.tabs[id];
  if (!tab || !message.trim()) throw new Error(msg("目标会话或消息无效"));
  const inQueue = !!(tab.queuedPrompts.length || groupOf(tab)==="pending" || groupOf(tab)==="running" || tab.chat.status === "starting");
  const ready = canLaunchTab(state,tab);
  const wait = !inQueue && ready && !canReserve(state,id);
  const status = wait ? "waiting" : "queued";
  updateJob(operation,{status,tabId:id});
  useApp.setState(s=>withTab(s,id,t=>({
    ...t,
    queuedPrompts:[...t.queuedPrompts,message],
    task: {
      ...t.task,
      routerQueue: [...(t.task?.routerQueue ?? t.queuedPrompts.map(() => null)), operation],
      ...(images?.length && {
        queuedImages: [...(t.task?.queuedImages ?? t.queuedPrompts.map(() => [])), images],
        queuedAttachments: [
          ...(t.task?.queuedAttachments ?? t.queuedPrompts.map((_, i) => resolveQueuedItemAttachments(t.task, i))),
          imagesToAttachments(images),
        ],
      }),
    },
  }),tab.queuedPrompts.length));
  if (!inQueue && ready) {
    waitingWorkers.set(id,operation);
    void drainWorkers();
  }
  return {operation,status, ...(!ready ? {reason:msg("{value}，已保留消息，请手动继续", { value: tabUnavailableReason(state,tab) })}:{})};
}

useApp.subscribe((state,prev)=>{
  if (state.tabs!==prev.tabs) {
    for(const tab of Object.values(state.tabs)) {
      if(tab.chat.sessionId && !prev.tabs[tab.id]?.chat.sessionId) bindNativeSession(tab);
      if(tab!==prev.tabs[tab.id] && tab.task?.routerJob) observeWorker(tab,prev.tabs[tab.id]);
    }
  }
  if (waitingWorkers.size && !draining && (state.tabs!==prev.tabs || state.settings!==prev.settings))
    queueMicrotask(()=>void drainWorkers());
});
