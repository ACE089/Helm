import { create } from "zustand";
import { bridge } from "./bridge";
import type {
  ExtensionsSnapshot,
  FileMeta,
  GuardStatus,
  HarnessStatus,
  InitResponse,
  PermissionDecision,
  ProviderProfileInput,
  ProviderResult,
  ProviderState,
  SessionEventPayload,
  SessionSummary,
  UiMode,
  WorktreeCreateArgs,
  WorktreeCreateResult,
} from "./bridge/types";
import {
  appendQueuedPrompt,
  attachmentsToUserImages,
  editQueuedPrompt,
  imagesToAttachments,
  normalizeAttachments,
  removeQueuedPromptAt,
  segmentsToPlainText,
  serializeDraftForSend,
  takeQueuedPromptAt,
  textToSegments,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
} from "./chat/composer-model";
import { createChatState, isInterruptedUserText, parseRateLimitEvent, reduceChat } from "./chat/reducer";
import {
  clampThoughtLevel,
  findModelThoughtLevels,
  orderAcpInitialConfig,
  sortThoughtLevels,
} from "./chat/acp-thought";
import type { ChatState, Item, LocalAction, RateLimitWindow, UserImage } from "./chat/types";
import { ACP_TURBO_MODE, harnessLabel, isAcp, type HarnessId } from "./harness";
import {
  applyTheme,
  loadInitModelCache,
  loadAcpDefaults,
  loadAcpModelThoughts,
  loadHarnessCatalog,
  loadRecentHarness,
  loadRateLimits,
  loadRecentModelPrefs,
  loadRecentProjects,
  loadSettings,
  loadWorkspaceMeta,
  saveInitModelCache,
  saveAcpDefaults,
  saveAcpModelThoughts,
  saveHarnessCatalog,
  saveRecentHarness,
  saveRateLimits,
  saveRecentModelPrefs,
  saveRecentProjects,
  saveSettings,
  saveWorkspaceMeta,
  type CachedModelInit,
  type AcpDefaults,
  type AcpModelThoughts,
  type HarnessCatalog,
  type RecentModelPref,
  type Settings,
  type SettingsSection,
  type SidebarSort,
  type SidebarTab,
  type SidebarView,
  type WorktreeSpace,
  type WorkspaceMeta,
} from "./settings";
import {
  isUntouchedNewChat,
  providerConfigFingerprint,
  providerSourceKey,
  resolveCatalogModels,
  resolveNewChatModelAndEffort,
} from "./provider/model-catalog";
import { createAbortError, isAbortError } from "./abort-error";
import { disposeCommitGen } from "./git/commit-gen";
import { normalizeGeneratedCommitMessage, resolveCommitGenModel } from "./git/commit-message";
import { formatDisplayPath } from "./git/path-format";
import { resolveSessionKey, useReviewStore } from "./review/store";
import { resolveWorkspaceFileRef } from "./ui/file-path-resolver";

export { isAbortError };

const MAX_LIVE_PROCESSES = 4;
const DEFAULT_PATH_NAME = "未选择文件夹";
export const WELCOME_TAB_ID = "__welcome__";
const BTW_PREFIX = "btw:";
const COMMIT_GEN_PREFIX = "btw:commit-gen:";
// The CLI retries on its own (up to 10 times, with backoff) when the provider accepts a request
// but never answers. A quiet wait is therefore normal; this is the ceiling for those retries.
const DEFAULT_COMMIT_GEN_TIMEOUT_MS = 150_000;

export interface GenerateCommitMessageParams {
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
  projectName: string;
  title: string | null;
  mode: UiMode;
  model: string | null;
  effort: string | null;
  modelTouched?: boolean;
  effortTouched?: boolean;
  queuedPrompts: string[];
  injectedPrompts: string[];
  startingPrompt: string | null;
  live: boolean;
  lastActiveAt: number;
  draft: string;
  segments: DraftSegment[];
  attachments: AttachmentItem[];
  images: UserImage[];
  unread: boolean;
  lastError: boolean;
  chat: ChatState;
}

export interface SideChatThread {
  id: string;
  title: string;
  live: boolean;
  draft: string;
  chat: ChatState;
  acpSessionId?: string;
  startToken?: number;
  deniedToolIds?: string[];
  acpReady?: boolean;
  acpWaitingPrompt?: boolean;
}

export interface SideChatPanelState {
  open: boolean;
  fullscreen: boolean;
  activeId: string;
  threads: SideChatThread[];
}

export type LauncherKind = "side_chat" | "review" | "files" | "terminal";
export type RightWorkbenchTabKind = LauncherKind | "launcher";

export interface RightWorkbenchTab {
  id: string;
  kind: RightWorkbenchTabKind;
  title: string;
  threadId?: string;
  fileRevealRequest?: FileRevealRequest | null;
}

export interface FileRevealRequest {
  path: string;
  line?: number;
  endLine?: number;
  fromTree?: boolean;
  seq: number;
}

export type ReviewRevealSource = "turn" | "header" | "launcher";
export type ReviewScopeHint = "turn" | "session" | "all";

export interface ReviewRevealRequest {
  filePath?: string;
  turnKey?: string;
  source?: ReviewRevealSource;
  scopeHint?: ReviewScopeHint;
  seq: number;
}

export interface ChatScrollRequest {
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

export interface ToastNotice {
  id: number;
  text: string;
  level: "info" | "warn" | "error";
}

export interface AppState {
  guard: GuardStatus | null;
  guardReceivedAt: number;
  cliVersion: string | null;
  authLoggedIn: boolean | null;
  sessions: SessionSummary[];
  harnessCatalog: HarnessCatalog;
  acpDefaults: AcpDefaults;
  acpModelThoughts: AcpModelThoughts;
  harnessStatuses: Partial<Record<HarnessId, HarnessStatus>>;
  harnessUsage: Partial<Record<HarnessId, { windows: RateLimitWindow[]; fetchedAtMs: number; error?: string }>>;
  tabs: Record<string, TabState>;
  welcomeTab: TabState;
  sideChats: Record<string, SideChatPanelState>;
  rightPanels: Record<string, RightPanelState>;
  activeTabId: string | null;
  lastInit: InitResponse | null;
  initModelCache: Record<string, CachedModelInit>;
  recentModelPrefs: Record<string, RecentModelPref>;
  extensions: ExtensionsSnapshot | null;
  settings: Settings;
  workspace: WorkspaceMeta;
  rateLimits: Record<string, RateLimitWindow>;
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

  boot: () => Promise<void>;
  refreshGuard: () => Promise<void>;
  refreshCliVersion: (cwd?: string | null) => Promise<void>;
  refreshSessions: () => Promise<void>;
  refreshHarnessStatus: () => Promise<void>;
  refreshHarnessModels: (harness: HarnessId, force?: boolean) => Promise<void>;
  refreshHarnessUsage: (harness: HarnessId, force?: boolean) => Promise<void>;
  setHarness: (harness: HarnessId) => void;
  setAcpConfig: (configId: string, value: string) => Promise<void>;
  setAcpDefault: (harness: HarnessId, configId: string, value: string | null) => void;
  respondAcp: (requestId: string, optionId: string | null) => Promise<void>;
  refreshExtensions: (cwd?: string | null) => Promise<void>;
  checkAuth: (cwd: string) => Promise<void>;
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
  newChat: (cwd: string) => void;
  setWelcomeCwd: (cwd: string) => void;
  openSession: (summary: SessionSummary) => Promise<void>;
  selectTab: (tabId: string) => void;
  setDraft: (text: string) => void;
  setDraftSegments: (segments: DraftSegment[]) => void;
  addImages: (images: UserImage[]) => void;
  removeImage: (id: string) => void;
  addAttachments: (items: AttachmentItem[]) => void;
  addFilePaths: (paths: string[]) => Promise<void>;
  removeAttachment: (id: string) => void;
  enqueuePrompt: (text: string, tabId?: string) => void;
  updateQueuedPrompt: (index: number, text: string, tabId?: string) => void;
  removeQueuedPrompt: (index: number, tabId?: string) => void;
  clearQueuedPrompts: (tabId?: string) => void;
  steerPrompt: (text: string, tabId?: string) => Promise<void>;
  sendQueuedNow: (index: number, tabId?: string) => Promise<void>;
  send: () => Promise<void>;
  stop: () => Promise<void>;
  setMode: (mode: UiMode) => Promise<void>;
  setModel: (model: string | null) => Promise<void>;
  setEffort: (effort: string | null) => Promise<void>;
  respond: (requestId: string, decision: PermissionDecision, remember: boolean) => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => void;
  setSettingsOpen: (open: boolean, section?: SettingsSection) => void;
  notify: (text: string, level?: "info" | "warn" | "error") => void;
  showToast: (text: string, level?: "info" | "warn" | "error") => void;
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
  setSideChatDraft: (text: string, tabId?: string, threadId?: string) => void;
  sendSideChat: (promptOverride?: string, tabId?: string, threadId?: string) => Promise<void>;
  stopSideChat: (tabId?: string, threadId?: string) => Promise<void>;
  clearSideChat: (tabId?: string, threadId?: string) => void;

  toggleRightPanel: (tabId?: string) => void;
  openRightLauncher: (tabId?: string) => void;
  chooseLauncherEntry: (kind: LauncherKind, tabId?: string, launcherTabId?: string) => void;
  openReviewTab: (tabId?: string) => void;
  openReviewInWorkbench: (opts?: {
    tabId?: string;
    filePath?: string;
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
      line?: number;
      endLine?: number;
      knownRelative?: boolean;
      newTab?: boolean;
      fromTree?: boolean;
      rightTabId?: string;
      restoreSourceFile?: { request: FileRevealRequest | null; expectedSeq: number };
    },
  ) => Promise<boolean>;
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
  insertTextIntoMainDraft: (text: string, tabId?: string) => void;
  generateCommitMessage: (params: GenerateCommitMessageParams) => Promise<string>;

  forkFromMessage: (tabId: string, itemId: string | null) => Promise<void>;
  forkAcpSession: (tabId: string) => Promise<void>;
  recallMessage: (tabId: string, itemId: string) => Promise<void>;

  togglePin: (key: string) => void;
  toggleArchive: (key: string) => void;
  deleteArchivedSession: (key: string) => Promise<boolean>;
  deleteAllArchivedSessions: () => Promise<number>;
  addProject: (cwd: string) => void;
  removeProject: (cwd: string) => void;
  renameSession: (key: string, title: string) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setSidebarView: (view: SidebarView) => void;
  setSidebarSort: (sort: SidebarSort) => void;
  toggleSidebarCollapsed: () => void;
  toggleProjectCollapsed: (cwd: string) => void;
  moveSessionOrder: (fromKey: string, toKey: string) => void;
}

let eventQueue: SessionEventPayload[] = [];
let flushScheduled = false;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let acpListTimer: ReturnType<typeof setTimeout> | null = null;
let acpListLastRun = 0;
let acpListInFlight = false;
const usageInFlight = new Set<HarnessId>();
const modelsInFlight = new Set<HarnessId>();
const knownSideSessionIds = new Set<string>();
const sideAttachInFlight = new Map<string, Promise<void>>();
const sideStopInFlight = new Map<string, Promise<boolean>>();
const sideStopFailed = new Set<string>();
const sideDeleteInFlight = new Map<string, Promise<void>>();
const forkInFlight = new Set<string>();
const recallInFlight = new Set<string>();
const openSessionInFlight = new Set<string>();
const modeSwitchInFlight = new Set<string>();
let sideStartSeq = 0;
const previewAgy = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("scenario") === "agy";
let recentHarness: HarnessId = previewAgy ? "antigravity" : loadRecentHarness();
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
    if (item.images.length === 0 && isInterruptedUserText(item.text)) continue;
    count += 1;
    lastId = item.id;
  }
  return { turnIndex: Math.max(0, count - 1), userItemId: lastId };
}

async function triggerTurnStartCapture(tabId: string, promptText: string): Promise<void> {
  const tab = useApp.getState().tabs[tabId];
  if (!tab || !tab.cwd) return;
  const sessionKey = resolveSessionKey(tab);
  const { turnIndex, userItemId } = resolveLatestRealUserTurn(tab.chat.items);
  const capturePromise = useReviewStore
    .getState()
    .beginTurnCapture({
      sessionKey,
      cwd: tab.cwd,
      turnIndex,
      userItemId,
      promptText,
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

function canLaunchTab(state: AppState, tab: TabState): boolean {
  return isAcp(tab.harness) || state.guard?.canLaunch === true;
}

function scheduleAcpList(force = false) {
  if (!useApp.getState().harnessStatuses.antigravity?.installed) return;
  if (force && acpListTimer) {
    clearTimeout(acpListTimer);
    acpListTimer = null;
  }
  const delay = force ? 0 : Math.max(0, acpListLastRun + 15_000 - Date.now());
  if (acpListInFlight || delay > 0) {
    if (!acpListTimer) acpListTimer = setTimeout(() => { acpListTimer = null; scheduleAcpList(force); }, Math.max(delay, acpListInFlight ? 1000 : 1));
    return;
  }
  acpListLastRun = Date.now();
  acpListInFlight = true;
  void bridge.acpListSessions("antigravity").then((sessions) => {
    const converted: SessionSummary[] = sessions.map((session) => {
      let cwd = session.cwd;
      if (cwd.includes("%")) {
        try { cwd = decodeURIComponent(cwd); } catch { /* keep undecoded */ }
      }
      const parsed = session.updatedAt ? Date.parse(session.updatedAt) : 0;
      return { id: session.sessionId, path: "", cwd, projectName: projectNameOf(cwd),
        title: session.title || "新会话", modifiedAtMs: parsed > 0 ? parsed : 0, harness: "antigravity" };
    });
    useApp.setState((state) => ({ sessions: [...state.sessions.filter((s) => s.harness !== "antigravity"), ...converted.filter((s) => !knownSideSessionIds.has(s.id) && !state.workspace.acpSideSessionIds.includes(s.id))] }));
  }).catch(() => undefined).finally(() => { acpListInFlight = false; });
}

function rememberSideSession(id: string) {
  knownSideSessionIds.add(id);
  useApp.setState((state) => {
    const workspace = { ...state.workspace, acpSideSessionIds: [...new Set([...state.workspace.acpSideSessionIds, id])] };
    saveWorkspaceMeta(workspace);
    return { workspace, sessions: state.sessions.filter((session) => session.harness !== "antigravity" || session.id !== id) };
  });
}

async function deleteSideSession(harness: HarnessId, id: string) {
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

function normalizePromptMatch(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function restoreInjectedPromptsToQueue(tabId: string) {
  useApp.setState((current) =>
    withTab(current, tabId, (t) =>
      t.injectedPrompts.length > 0
        ? {
            ...t,
            queuedPrompts: [...t.injectedPrompts, ...t.queuedPrompts],
            injectedPrompts: [],
          }
        : t,
    ),
  );
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  if (document.visibilityState === "visible") {
    requestAnimationFrame(flushEvents);
  } else {
    setTimeout(flushEvents, 16);
  }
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
  const queuedToSend: { tabId: string; prompt: string }[] = [];
  const sideReady: { tabId: string; id: string; orphan: boolean }[] = [];
  const sidePermissions: { tabId: string; requestId: string; optionId: string | null }[] = [];
  const usageToRefresh = new Set<HarnessId>();
  const sessionsToMigrate: { fromKey: string; toKey: string }[] = [];
  const turnsToFinish: { sessionKey: string; cwd: string }[] = [];

  useApp.setState((state) => {
    let tabs = state.tabs;
    let tabsChanged = false;
    const sideChats = { ...state.sideChats };
    let sideChatsChanged = false;
    let lastInit = state.lastInit;
    let initModelCache = state.initModelCache;
    let initModelCacheChanged = false;
    let nextRateLimits = state.rateLimits;
    let rateLimitsChanged = false;
    let harnessCatalog = state.harnessCatalog;
    let catalogChanged = false;

    const recordInit = (response: InitResponse) => {
      lastInit = response;
      if (response.models?.length) {
        const sourceKey = providerSourceKey(state.provider);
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

    for (const { tabId, event } of batch) {
      if (isEphemeralProcessId(tabId)) continue;
      if (event.kind === "cli") {
        const parsedLimits = parseRateLimitEvent(event.value, now);
        if (parsedLimits.length > 0) {
          if (!rateLimitsChanged) {
            nextRateLimits = { ...nextRateLimits };
            rateLimitsChanged = true;
          }
          for (const win of parsedLimits) {
            nextRateLimits[win.key] = win;
          }
        }
      }

      const parsedSide = parseSideChatProcessId(tabId);
      if (parsedSide) {
        const { mainId, threadId } = parsedSide;
        const panel = sideChats[mainId];
        const threadIdx = panel?.threads.findIndex((t) => t.id === threadId) ?? -1;
        if (event.kind === "acp_ready") {
          const thread = threadIdx < 0 ? undefined : panel?.threads[threadIdx];
          if (thread?.live || thread?.acpSessionId !== event.sessionId) {
            sideReady.push({ tabId, id: event.sessionId, orphan: !thread?.live });
          }
        }
        if (!panel || threadIdx < 0) continue;
        if (event.kind === "init") recordInit(event.response);
        if (event.kind === "cli" && event.value.type === "result" && event.value.is_error !== true) authOk = true;
        const thread = panel.threads[threadIdx];
        if (!thread.live) continue;
        if (event.kind === "acp_turn_end" && state.harnessUsage[thread.chat.harness] &&
          now - state.harnessUsage[thread.chat.harness]!.fetchedAtMs > 300_000) usageToRefresh.add(thread.chat.harness);
        const nextThreads = panel.threads.slice();
        let chat = reduceChat(thread.chat, event, now);
        if (event.kind === "acp_ready" && thread.acpWaitingPrompt) chat = { ...chat, status: "running" };
        let deniedToolIds = thread.deniedToolIds ?? [];
        if (event.kind === "acp_permission") {
          const options = Array.isArray(event.options) ? event.options : [];
          const reject = options.find((option) => option && typeof option === "object" && "kind" in option && option.kind === "reject_once") as { optionId?: string } | undefined;
          const pending = chat.pending.find((request) => request.requestId === event.requestId);
          chat = reduceChat(chat, { kind: "local_resolve", requestId: event.requestId }, now);
          if (pending?.toolUseId) {
            deniedToolIds = [...new Set([...deniedToolIds, pending.toolUseId])];
            chat = reduceChat(chat, { kind: "local_denied", toolUseId: pending.toolUseId }, now);
          }
          sidePermissions.push({ tabId, requestId: event.requestId, optionId: reject?.optionId ?? null });
        }
        if (event.kind === "acp_update" && event.update && typeof event.update === "object" &&
          "toolCallId" in event.update && typeof event.update.toolCallId === "string" &&
          deniedToolIds.includes(event.update.toolCallId)) {
          chat = reduceChat(chat, { kind: "local_denied", toolUseId: event.update.toolCallId }, now);
        }
        nextThreads[threadIdx] = {
          ...thread,
          chat,
          deniedToolIds,
          ...(event.kind === "acp_ready" ? { acpSessionId: event.sessionId } : {}),
          ...(event.kind === "acp_ready" ? { acpReady: true, acpWaitingPrompt: false } : {}),
          live: event.kind === "exit" ? false : thread.live,
        };
        sideChats[mainId] = { ...panel, threads: nextThreads };
        sideChatsChanged = true;
        continue;
      }

      const tab = tabs[tabId];
      if (!tab) continue;
      if (event.kind === "init") recordInit(event.response);
      const chat = reduceChat(tab.chat, event, now);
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
      if (isAcp(tab.harness) && (event.kind === "acp_ready" || event.kind === "acp_config" ||
        (event.kind === "acp_update" && (event.update as { sessionUpdate?: string } | null)?.sessionUpdate === "config_option_update"))) {
        if (chat.acp) {
          const prevEntry = harnessCatalog[tab.harness];
          const modelOpt = chat.acp.configOptions.find((o) => (o.category ?? o.id) === "model");
          const thoughtOpt = chat.acp.configOptions.find((o) => (o.category ?? o.id) === "thought_level");
          const nextThoughtMap = { ...(prevEntry?.thoughtLevelsByModel ?? {}) };
          if (modelOpt?.currentValue) {
            nextThoughtMap[modelOpt.currentValue] = thoughtOpt
              ? sortThoughtLevels(thoughtOpt.options.map((o) => o.value))
              : [];
          }
          harnessCatalog = {
            ...harnessCatalog,
            [tab.harness]: {
              ...prevEntry,
              configOptions: chat.acp.configOptions,
              thoughtLevelsByModel: nextThoughtMap,
              ...(chat.acp.agentVersion ? { agentVersion: chat.acp.agentVersion } : {}),
              updatedAtMs: now,
            },
          };
          catalogChanged = true;
        }
      }
      let nextUnread = tab.unread;
      let nextLastError = tab.lastError;
      if (cliTurnFinished || isAcpEnd) {
        if (tab.cwd) {
          turnsToFinish.push({ sessionKey: chat.sessionId || tabId, cwd: tab.cwd });
        }
        if (isAcpEnd) shouldRefreshAcpSessions = true;
        else shouldRefreshSessions = true;
        const isError = Boolean(turnEnd?.isError);
        if (!isAcpEnd && !isError && !turnEnd?.interrupted) authOk = true;
        nextLastError = isError;
        if (event.kind === "acp_turn_end" && state.harnessUsage[tab.harness] &&
          now - state.harnessUsage[tab.harness]!.fetchedAtMs > 300_000) usageToRefresh.add(tab.harness);
        if (tabId !== state.activeTabId) nextUnread = true;
      }
      if (event.kind === "exit" && tab.live && event.code !== 0 && event.code !== null) {
        nextLastError = true;
      }
      if (event.kind === "exit" && isAcp(tab.harness)) shouldRefreshAcpSessions = true;
      let nextQueuedPrompts = tab.queuedPrompts;
      let nextInjectedPrompts = tab.injectedPrompts;
      const appendedUser =
        chat.items.length > tab.chat.items.length && lastItem?.kind === "user"
          ? lastItem
          : null;
      if (appendedUser && nextInjectedPrompts.length > 0) {
        const target = normalizePromptMatch(appendedUser.text);
        const idx = nextInjectedPrompts.findIndex((p) => normalizePromptMatch(p) === target);
        if (idx >= 0) {
          nextInjectedPrompts = [
            ...nextInjectedPrompts.slice(0, idx),
            ...nextInjectedPrompts.slice(idx + 1),
          ];
        } else if (event.kind === "cli" && event.value.isReplay === true) {
          nextInjectedPrompts = nextInjectedPrompts.slice(1);
        }
      }
      if (event.kind === "acp_ready" && isAcp(tab.harness) && chat.status === "idle" && chat.pending.length === 0 &&
        nextInjectedPrompts.length === 0 && nextQueuedPrompts.length > 0) {
        const [nextPrompt, ...restQueue] = nextQueuedPrompts;
        nextQueuedPrompts = restQueue;
        queuedToSend.push({ tabId, prompt: nextPrompt });
      }
      if (cliTurnFinished || isAcpEnd) {
        if (turnEnd?.interrupted || turnEnd?.isError) {
          nextInjectedPrompts = [];
        } else if (
          nextInjectedPrompts.length === 0 &&
          tab.queuedPrompts.length > 0 &&
          (isAcpEnd || tab.chat.pending.length === 0) &&
          chat.pending.length === 0 &&
          canLaunchTab(state, tab)
        ) {
          const [nextPrompt, ...restQueue] = tab.queuedPrompts;
          nextQueuedPrompts = restQueue;
          queuedToSend.push({ tabId, prompt: nextPrompt });
        }
      }
      if (event.kind === "exit" && nextInjectedPrompts.length > 0) {
        nextQueuedPrompts = [...nextInjectedPrompts, ...nextQueuedPrompts];
        nextInjectedPrompts = [];
      }
      if (!tabsChanged) tabs = { ...state.tabs };
      tabs[tabId] = {
        ...tab,
        chat,
        ...(chat.acp?.title && chat.acp.title !== tab.chat.acp?.title ? { title: chat.acp.title } : {}),
        queuedPrompts: nextQueuedPrompts,
        injectedPrompts: nextInjectedPrompts,
        live: event.kind === "exit" ? false : tab.live,
        ...(event.kind === "exit" ? { startingPrompt: null } : {}),
        unread: nextUnread,
        lastError: nextLastError,
      };
      tabsChanged = true;
    }

    if (rateLimitsChanged) {
      saveRateLimits(nextRateLimits);
    }
    if (initModelCacheChanged) {
      saveInitModelCache(initModelCache);
    }
    if (catalogChanged) saveHarnessCatalog(harnessCatalog);

    return {
      ...(tabsChanged ? { tabs } : {}),
      ...(sideChatsChanged ? { sideChats } : {}),
      ...(rateLimitsChanged ? { rateLimits: nextRateLimits } : {}),
      ...(initModelCacheChanged ? { initModelCache } : {}),
      ...(catalogChanged ? { harnessCatalog } : {}),
      lastInit,
      ...(authOk ? { authLoggedIn: true } : {}),
    };
  });

  for (const item of sessionsToMigrate) {
    useReviewStore.getState().migrateSessionKey(item.fromKey, item.toKey);
  }
  for (const item of turnsToFinish) {
    void useReviewStore.getState().finishTurnCapture(item);
  }
  if (shouldRefreshSessions) {
    scheduleSessionRefresh();
  }
  if (shouldRefreshAcpSessions) scheduleAcpList();
  for (const item of sideReady) {
    rememberSideSession(item.id);
    if (item.orphan && !sideStopFailed.has(item.tabId)) void stopSideProcessAndWait(item.tabId)
      .then((stopped) => stopped ? deleteSideSession("antigravity", item.id) : undefined).catch(() => undefined);
  }
  for (const item of sidePermissions) void bridge.acpRespondPermission(item.tabId, item.requestId, item.optionId).catch(() => undefined);
  for (const harness of usageToRefresh) void useApp.getState().refreshHarnessUsage(harness, true);
  for (const item of queuedToSend) {
    void sendQueuedPrompt(item.tabId, item.prompt, true);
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

function defaultNewChatModelAndEffort(state: {
  lastInit: InitResponse | null;
  initModelCache: Record<string, CachedModelInit>;
  provider: ProviderState | null;
  settings: Settings;
  recentModelPrefs: Record<string, RecentModelPref>;
}): { model: string | null; effort: string | null } {
  const models = resolveCatalogModels({
    lastInit: state.lastInit,
    initModelCache: state.initModelCache,
    provider: state.provider,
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

function resolveDefaultWelcomeCwd(
  recentProjects: string[],
  managedProjects: string[],
  sessions: SessionSummary[],
): string {
  return recentProjects[0] ?? managedProjects[0] ?? sessions[0]?.cwd ?? "";
}

function makeTab(
  overrides: Partial<TabState> & Pick<TabState, "id" | "cwd">,
  settings: Settings,
  defaults?: { model: string | null; effort: string | null },
): TabState {
  const mode = overrides.mode ?? settings.defaultMode;
  const harness = overrides.harness ?? (settings.defaultHarness === "recent" ? recentHarness : settings.defaultHarness);
  return {
    harness,
    acpConfig: { ...(loadAcpDefaults()[harness] ?? {}) },
    projectName: projectNameOf(overrides.cwd),
    title: null,
    mode,
    model: defaults ? defaults.model : settings.defaultModel,
    effort: defaults ? defaults.effort : settings.defaultEffort,
    modelTouched: false,
    effortTouched: false,
    queuedPrompts: [],
    injectedPrompts: [],
    startingPrompt: null,
    live: false,
    lastActiveAt: Date.now(),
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
  };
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

function sideChatProcessId(mainId: string, threadId: string): string {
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

function makeSideChatThread(cwd?: string, index = 1, harness: HarnessId = "claude"): SideChatThread {
  return {
    id: newSideChatId(),
    title: defaultSideChatTitle(index),
    live: false,
    draft: "",
    chat: createChatState({ cwd, harness }),
  };
}

function makeSideChatPanel(cwd?: string, overrides: Partial<SideChatPanelState> = {}, harness: HarnessId = "claude"): SideChatPanelState {
  const first = makeSideChatThread(cwd, 1, harness);
  return {
    open: false,
    fullscreen: false,
    activeId: first.id,
    threads: [first],
    ...overrides,
  };
}

function ensurePanelHasThread(panel: SideChatPanelState, cwd?: string, harness: HarnessId = "claude"): SideChatPanelState {
  if (panel.threads.length > 0) {
    const validActive = panel.threads.some((t) => t.id === panel.activeId)
      ? panel.activeId
      : panel.threads[0].id;
    return validActive === panel.activeId ? panel : { ...panel, activeId: validActive };
  }
  const first = makeSideChatThread(cwd, 1, harness);
  return { ...panel, threads: [first], activeId: first.id };
}

function withTab(state: AppState, tabId: string, patch: (tab: TabState) => TabState): Partial<AppState> {
  const tab = state.tabs[tabId];
  if (!tab) return {};
  return { tabs: { ...state.tabs, [tabId]: patch(tab) } };
}

function withActiveOrWelcomeTab(state: AppState, patch: (tab: TabState) => TabState): Partial<AppState> {
  if (state.activeTabId) {
    return withTab(state, state.activeTabId, patch);
  }
  return { welcomeTab: patch(state.welcomeTab) };
}

function newRightTabId(prefix: "sc" | "rev" | "files" | "term" | "launch"): string {
  return `rt-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

const WORKBENCH_TAB_DEFAULTS = {
  review: { prefix: "rev", title: "改动 Review" },
  files: { prefix: "files", title: "查看文件" },
  terminal: { prefix: "term", title: "终端" },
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
  const cwd = state.tabs[mainTabId]?.cwd;
  const existing = state.sideChats[mainTabId] ?? makeSideChatPanel(cwd, {}, state.tabs[mainTabId]?.harness);
  return { sideChats: { ...state.sideChats, [mainTabId]: patch(existing, cwd) } };
}

function withSideChatThread(
  state: AppState,
  mainTabId: string,
  threadId: string | undefined,
  patch: (thread: SideChatThread) => SideChatThread,
): Partial<AppState> {
  return withSideChatPanel(state, mainTabId, (panel, cwd) => {
    const ready = ensurePanelHasThread(panel, cwd, state.tabs[mainTabId]?.harness);
    const targetId = threadId ?? ready.activeId;
    const idx = ready.threads.findIndex((t) => t.id === targetId);
    if (idx < 0) return ready;
    const threads = ready.threads.slice();
    threads[idx] = patch(threads[idx]);
    return { ...ready, threads };
  });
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
  return Object.values(state.tabs).filter((tab) => tab.live);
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
  const isRaster = ext in imageMedia;
  const fileKind: AttachmentKind =
    isRaster || ["svg", "bmp", "ico"].includes(ext)
      ? "image"
      : ["mp4", "mov", "webm", "mkv", "avi", "m4v"].includes(ext)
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
    mediaType: imageMedia[ext] ?? null,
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

export const useApp = create<AppState>((set, get) => {
  const updateWorkspace = (updater: (prev: WorkspaceMeta) => WorkspaceMeta) => {
    set((state) => {
      const next = updater(state.workspace);
      saveWorkspaceMeta(next);
      return { workspace: next };
    });
  };

  const deleteArchivedOne = async (key: string, silentSuccess: boolean): Promise<boolean> => {
    const initial = get();

    const matchingTab = Object.values(initial.tabs).find((t) => t.chat.sessionId === key || t.id === key);
    const matchingSession = initial.sessions.find(
      (s) => s.id === key || (matchingTab?.chat.sessionId !== undefined && s.id === matchingTab.chat.sessionId),
    );
    if (!initial.workspace.archivedIds.includes(key) && matchingTab?.harness !== "antigravity" && matchingSession?.harness !== "antigravity") return false;
    const harness = matchingTab?.harness ?? matchingSession?.harness ?? "claude";

    const hasLiveSideChat = matchingTab
      ? Boolean(initial.sideChats[matchingTab.id]?.threads.some((t) => t.live))
      : false;
    if (matchingTab && (isAcp(harness) || matchingTab.live || hasLiveSideChat)) {
      if (!await get().stopProcess(matchingTab.id) && isAcp(harness)) {
        get().showToast("会话仍在退出，请稍后再删", "error");
        return false;
      }
    }
    const latestTab = matchingTab ? get().tabs[matchingTab.id] : undefined;
    const sessionId = matchingSession?.id ?? latestTab?.chat.sessionId ?? matchingTab?.chat.sessionId ?? null;
    if (sessionId) {
      try {
        if (isAcp(harness)) {
          if (await bridge.acpDeleteSessions(harness, [sessionId]) !== 1) throw new Error("未删除会话");
          scheduleAcpList(true);
        } else await bridge.deleteSession(sessionId);
      } catch (error) {
        get().showToast(`删除会话失败：${errorText(error)}`, "error");
        return false;
      }
    }
    if (matchingTab && isAcp(harness)) {
      for (const thread of get().sideChats[matchingTab.id]?.threads ?? []) {
        if (thread.acpSessionId) await closeSideProcess(matchingTab.id, thread, harness);
      }
    }

    const keysToRemove = new Set<string>([key]);
    if (matchingTab) keysToRemove.add(matchingTab.id);
    if (sessionId) keysToRemove.add(sessionId);

    // Commit drafts and generations outlive the Review pane, so they end with the tab itself.
    if (matchingTab) disposeCommitGen(matchingTab.id);

    set((state) => {
      const nextTabs = { ...state.tabs };
      const nextSideChats = { ...state.sideChats };
      const nextRightPanels = { ...state.rightPanels };
      if (matchingTab) {
        delete nextTabs[matchingTab.id];
        delete nextSideChats[matchingTab.id];
        delete nextRightPanels[matchingTab.id];
      }

      const nextAliases = { ...state.workspace.sessionAliases };
      for (const removeKey of keysToRemove) {
        delete nextAliases[removeKey];
      }
      const nextWorkspace: WorkspaceMeta = {
        ...state.workspace,
        archivedIds: state.workspace.archivedIds.filter((k) => !keysToRemove.has(k)),
        pinnedIds: state.workspace.pinnedIds.filter((k) => !keysToRemove.has(k)),
        manualOrder: state.workspace.manualOrder.filter((k) => !keysToRemove.has(k)),
        sessionAliases: nextAliases,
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
        tabs: nextTabs,
        sideChats: nextSideChats,
        rightPanels: nextRightPanels,
        activeTabId: nextActiveTabId,
        sessions: nextSessions,
        workspace: nextWorkspace,
      };
    });

    if (!silentSuccess) {
      get().showToast("已永久删除会话", "info");
    }
    return true;
  };

  const promoteWelcomeTab = (cwdOverride?: string): string | null => {
    const state = get();
    const welcome = state.welcomeTab;
    const cwd = (cwdOverride ?? welcome.cwd).trim();
    if (!cwd) return null;

    const id = newTabId();
    const now = Date.now();
    const cliMode = welcome.mode === "bypass" ? "default" : welcome.mode;
    const promotedTab: TabState = {
      ...welcome,
      id,
      cwd,
      projectName: projectNameOf(cwd),
      lastActiveAt: now,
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

    set((prev) => ({
      tabs: { ...prev.tabs, [id]: promotedTab },
      activeTabId: id,
      welcomeTab: resetWelcome,
      recentProjects: rememberProject(prev.recentProjects, cwd),
    }));
    if (!isAcp(promotedTab.harness) && get().authLoggedIn === null && get().guard?.canLaunch) {
      void get().checkAuth(cwd);
    }
    return id;
  };

  const initialSettings = previewAgy ? { ...loadSettings(), defaultHarness: "recent" as const } : loadSettings();
  const initialWorkspace = loadWorkspaceMeta();
  for (const id of initialWorkspace.acpSideSessionIds) knownSideSessionIds.add(id);
  const initialRecentProjects = loadRecentProjects();
  const initialInitModelCache = loadInitModelCache();
  const initialRecentModelPrefs = loadRecentModelPrefs();
  const initialWelcomeCwd = resolveDefaultWelcomeCwd(
    initialRecentProjects,
    initialWorkspace.managedProjects,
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
    guardReceivedAt: 0,
    cliVersion: null,
    authLoggedIn: null,
    sessions: [],
    harnessCatalog: loadHarnessCatalog(),
    acpDefaults: loadAcpDefaults(),
    acpModelThoughts: loadAcpModelThoughts(),
    harnessStatuses: {},
    harnessUsage: {},
    tabs: {},
    welcomeTab: makeTab(
      { id: WELCOME_TAB_ID, cwd: initialWelcomeCwd },
      initialSettings,
      initialWelcomeDefaults,
    ),
    sideChats: {},
    rightPanels: {},
    activeTabId: null,
    lastInit: null,
    initModelCache: initialInitModelCache,
    recentModelPrefs: initialRecentModelPrefs,
    extensions: null,
    settings: initialSettings,
    workspace: initialWorkspace,
    rateLimits: loadRateLimits(),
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

    boot: async () => {
      const { settings } = get();
      applyTheme(settings.theme);
      await bridge.onSessionEvent((payload) => {
        if (isEphemeralProcessId(payload.tabId)) return;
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
      await bridge.onGuardStatus((status) => {
        const shouldFetchVersion = status.reachable && get().cliVersion === null;
        set({
          guard: status,
          guardReceivedAt: Date.now(),
          ...(status.reachable ? {} : { cliVersion: null }),
        });
        if (shouldFetchVersion) void get().refreshCliVersion();
      });
      void get().refreshHarnessStatus();
      for (const id of get().workspace.acpSideSessionIds) void deleteSideSession("antigravity", id);
      await get().refreshGuard();
      await get().refreshSessions();
      void get().refreshProvider();
      void get().refreshExtensions();
      set({ booted: true });
    },

    refreshHarnessUsage: async (harness, force = false) => {
      const previous = get().harnessUsage[harness];
      if (!isAcp(harness) || usageInFlight.has(harness) ||
        (!force && previous && Date.now() - previous.fetchedAtMs < 60_000)) return;
      usageInFlight.add(harness);
      try {
        const usage = await bridge.harnessUsage(harness);
        const now = Date.now();
        const windows = usage.groups.flatMap((group) => group.buckets.map((bucket): RateLimitWindow => {
          const reset = bucket.resetTime ? Date.parse(bucket.resetTime) : 0;
          return { key: bucket.id, group: group.name,
            label: bucket.window === "weekly" ? "每周额度" : bucket.window === "5h" ? "5 小时额度" : bucket.name,
            usedPercent: Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100)),
            ...(reset > 0 ? { resetsAtMs: reset } : {}), updatedAtMs: now };
        }));
        set((state) => ({ harnessUsage: { ...state.harnessUsage, [harness]: { windows, fetchedAtMs: now } } }));
      } catch (error) {
        set((state) => ({ harnessUsage: { ...state.harnessUsage, [harness]: {
          windows: state.harnessUsage[harness]?.windows ?? [], fetchedAtMs: Date.now(), error: errorText(error),
        } } }));
      } finally {
        usageInFlight.delete(harness);
      }
    },

    refreshGuard: async () => {
      try {
        const status = await bridge.guardStatus();
        set({ guard: status, guardReceivedAt: Date.now() });
        if (status.reachable) {
          void get().refreshCliVersion();
        } else {
          set({ cliVersion: null });
        }
      } catch {
        set({ guard: null, cliVersion: null });
      }
    },

    refreshCliVersion: async (cwd) => {
      if (!get().guard?.reachable) {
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
        set({ cliVersion: version });
      } catch {
        // preserve existing cliVersion on transient errors
      }
    },

    refreshSessions: async () => {
      try {
        const sessions = (await bridge.listSessions()).map((session) => ({ ...session, harness: "claude" as const }));
        set((state) => {
          const autoCwd = !state.welcomeTab.cwd
            ? resolveDefaultWelcomeCwd(
                state.recentProjects,
                state.workspace.managedProjects,
                sessions,
              )
            : "";
          return {
            sessions: [...sessions, ...state.sessions.filter((item) => item.harness === "antigravity")],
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
        set((state) => ({ sessions: state.sessions.filter((item) => item.harness === "antigravity") }));
      }
    },

    refreshHarnessStatus: async () => {
      try {
        const status = await bridge.harnessStatus("antigravity");
        set((state) => ({ harnessStatuses: { ...state.harnessStatuses, antigravity: status } }));
        if (status.installed) {
          scheduleAcpList();
          void get().refreshHarnessModels("antigravity");
        }
      } catch {
        // Preserve the last successful status.
      }
    },

    refreshHarnessModels: async (harness, force = false) => {
      if (!isAcp(harness) || modelsInFlight.has(harness)) return;
      const existing = get().harnessCatalog[harness];
      if (!force && existing?.modelCapabilities && existing.modelCapabilities.length > 0 && Date.now() - existing.updatedAtMs < 300_000) {
        return;
      }
      modelsInFlight.add(harness);
      try {
        const capabilities = await bridge.harnessModels(harness);
        if (!Array.isArray(capabilities) || capabilities.length === 0) return;
        set((state) => {
          const prev = state.harnessCatalog[harness];
          const nextCatalog: HarnessCatalog = {
            ...state.harnessCatalog,
            [harness]: {
              configOptions: prev?.configOptions ?? [],
              ...(prev?.agentVersion ? { agentVersion: prev.agentVersion } : {}),
              ...(prev?.thoughtLevelsByModel ? { thoughtLevelsByModel: prev.thoughtLevelsByModel } : {}),
              modelCapabilities: capabilities,
              updatedAtMs: Date.now(),
            },
          };
          saveHarnessCatalog(nextCatalog);
          return { harnessCatalog: nextCatalog };
        });
      } catch {
        // Preserve any cached capabilities on transient CLI errors.
      } finally {
        modelsInFlight.delete(harness);
      }
    },

    setHarness: (harness) => {
      const state = get();
      const tab = state.activeTabId ? state.tabs[state.activeTabId] : state.welcomeTab;
      if (!tab || !isUntouchedNewChat(tab)) return;
      recentHarness = harness;
      saveRecentHarness(harness);
      const update = (t: TabState): TabState => ({ ...t, harness, acpConfig: { ...(state.acpDefaults[harness] ?? {}) }, chat: { ...t.chat, harness, acp: undefined } });
      if (state.activeTabId) set((s) => withTab(s, state.activeTabId!, update));
      else set((s) => ({ welcomeTab: update(s.welcomeTab) }));
    },

    setAcpDefault: (harness, configId, value) => {
      set((state) => {
        const catalog = state.harnessCatalog[harness];
        const modelOption = catalog?.configOptions.find((o) => (o.category ?? o.id) === "model");
        const thoughtOption = catalog?.configOptions.find((o) => (o.category ?? o.id) === "thought_level");
        const modelId = modelOption?.id ?? "model";
        const thoughtId = thoughtOption?.id ?? "thought_level";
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
                delete values[thoughtId];
              } else {
                const candidate = remembered ?? values[thoughtId];
                if (candidate) {
                  const clamped = clampThoughtLevel(candidate, supported, thoughtOption?.currentValue);
                  if (clamped) values[thoughtId] = clamped;
                }
              }
            } else if (remembered) {
              values[thoughtId] = remembered;
            }
          }
        }

        const acpDefaults = { ...state.acpDefaults, [harness]: values };
        saveAcpDefaults(acpDefaults);
        if (state.welcomeTab.harness !== harness) return { acpDefaults, acpModelThoughts };
        const acpConfig = { ...state.welcomeTab.acpConfig };
        if (value === null) delete acpConfig[configId];
        else acpConfig[configId] = value;
        if (configId === modelId) {
          if (values[thoughtId]) acpConfig[thoughtId] = values[thoughtId];
          else delete acpConfig[thoughtId];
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
      const catalog = state.harnessCatalog[harness];
      const acpOptions = (tab.live ? tab.chat.acp?.configOptions : catalog?.configOptions) ?? [];
      const modelOption = acpOptions.find((o) => (o.category ?? o.id) === "model");
      const thoughtOption = acpOptions.find((o) => (o.category ?? o.id) === "thought_level");
      const modeOption = acpOptions.find((o) => (o.category ?? o.id) === "mode");
      const modelId = modelOption?.id ?? "model";
      const thoughtId = thoughtOption?.id ?? "thought_level";
      const modeId = modeOption?.id ?? "mode";
      const isModelChange = configId === modelId;
      const isThoughtChange = configId === thoughtId;
      const isModeChange = configId === modeId;

      const targetTurbo = isModeChange && value === ACP_TURBO_MODE;
      const currentlyTurbo = tab.live
        ? Boolean(tab.acpSkipPermissions)
        : tab.acpConfig[modeId] === ACP_TURBO_MODE;

      // Live session entering or leaving Turbo (--dangerously-skip-permissions) requires an idle seamless reconnect.
      if (tabId && tab.live && isModeChange && targetTurbo !== currentlyTurbo) {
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
        if (modelOption?.currentValue) liveMergedConfig[modelId] = modelOption.currentValue;
        if (thoughtOption?.currentValue) liveMergedConfig[thoughtId] = thoughtOption.currentValue;
        liveMergedConfig[modeId] = value;

        const nextHarnessDefaults = { ...state.acpDefaults[harness], [configId]: value };
        const acpDefaults = { ...state.acpDefaults, [harness]: nextHarnessDefaults };
        saveAcpDefaults(acpDefaults);

        set((s) => ({
          ...withTab(s, tabId, (t) => ({
            ...t,
            acpConfig: liveMergedConfig,
            acpSkipPermissions: targetTurbo,
          })),
          acpDefaults,
        }));

        try {
          const stopped = await bridge.acpStopWait(tabId);
          if (!stopped) {
            set((s) =>
              withTab(s, tabId, (t) => ({
                ...t,
                acpConfig: previousConfig,
                acpSkipPermissions: previousSkip,
              })),
            );
            notice(tabId, "会话进程尚未退出，暂无法切换权限模式", "warn");
            return;
          }

          const latestTab = get().tabs[tabId];
          if (!latestTab) return;
          const latestCatalog = get().harnessCatalog[harness];
          const selectedModel = liveMergedConfig[modelId] ?? modelOption?.currentValue;
          const modelChoice = modelOption?.options.find((o) => o.value === selectedModel);
          const supportedLevels = findModelThoughtLevels({
            modelValue: selectedModel,
            modelName: modelChoice?.name,
            modelCapabilities: latestCatalog?.modelCapabilities,
            thoughtLevelsByModel: latestCatalog?.thoughtLevelsByModel,
          });
          const resumeSessionId = latestTab.chat.sessionId ?? null;

          dispatchLocal(tabId, { kind: "local_status", status: "starting" });
          await bridge.acpStart({
            tabId,
            harness,
            cwd: latestTab.cwd,
            resumeSessionId,
            resumeWithoutReplay: Boolean(resumeSessionId),
            dangerouslySkipPermissions: targetTurbo,
            initialConfig: orderAcpInitialConfig(liveMergedConfig, supportedLevels),
          });
          set((s) =>
            withTab(s, tabId, (t) => ({
              ...t,
              live: true,
              acpSkipPermissions: targetTurbo,
            })),
          );
        } catch (error) {
          set((s) =>
            withTab(s, tabId, (t) => ({
              ...t,
              live: false,
              acpConfig: previousConfig,
              acpSkipPermissions: previousSkip,
            })),
          );
          dispatchLocal(tabId, { kind: "local_status", status: "idle" });
          notice(tabId, `切换权限模式失败：${errorText(error)}`, "warn");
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

      if (isThoughtChange) {
        const currentModel = tab.live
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
        const supported = findModelThoughtLevels({
          modelValue: value,
          modelName: targetChoice?.name,
          modelCapabilities: catalog?.modelCapabilities,
          thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
        });
        const remembered = acpModelThoughts[harness]?.[value];
        const currentThought = tab.live
          ? (thoughtOption?.currentValue ?? tab.acpConfig[thoughtId])
          : (tab.acpConfig[thoughtId] ?? thoughtOption?.currentValue);

        if (supported !== null) {
          if (supported.length === 0) {
            clearThought = true;
          } else {
            nextThoughtToApply = clampThoughtLevel(
              remembered ?? currentThought,
              supported,
              thoughtOption?.currentValue,
            );
          }
        } else if (remembered) {
          nextThoughtToApply = remembered;
        }
      }

      const nextHarnessDefaults = { ...state.acpDefaults[harness], [configId]: value };
      if (isModelChange) {
        if (clearThought) delete nextHarnessDefaults[thoughtId];
        else if (nextThoughtToApply !== undefined) nextHarnessDefaults[thoughtId] = nextThoughtToApply;
      }
      const acpDefaults = { ...state.acpDefaults, [harness]: nextHarnessDefaults };
      saveAcpDefaults(acpDefaults);

      const update = (t: TabState): TabState => {
        const nextAcpConfig = { ...t.acpConfig, [configId]: value };
        if (isModelChange) {
          if (clearThought) delete nextAcpConfig[thoughtId];
          else if (nextThoughtToApply !== undefined) nextAcpConfig[thoughtId] = nextThoughtToApply;
        }
        return { ...t, acpConfig: nextAcpConfig };
      };
      if (tabId) set((s) => ({ ...withTab(s, tabId, update), acpDefaults, acpModelThoughts }));
      else set((s) => ({ welcomeTab: update(s.welcomeTab), acpDefaults, acpModelThoughts }));

      if (tabId && tab.live) {
        try {
          await bridge.acpSetConfig(tabId, configId, value);
          if (isModelChange && nextThoughtToApply !== undefined) {
            const latestOptions = get().tabs[tabId]?.chat.acp?.configOptions ?? [];
            const latestThought = latestOptions.find((o) => (o.category ?? o.id) === "thought_level");
            if (
              latestThought &&
              latestThought.currentValue !== nextThoughtToApply &&
              latestThought.options.some((o) => o.value === nextThoughtToApply)
            ) {
              await bridge.acpSetConfig(tabId, latestThought.id, nextThoughtToApply).catch(() => undefined);
            }
          }
        } catch (error) {
          set((s) => withTab(s, tabId, (t) => {
            if (t.acpConfig[configId] !== value) return t;
            return { ...t, acpConfig: previousConfig };
          }));
          notice(tabId, `设置未生效：${errorText(error)}`, "warn");
        }
      }
    },

    respondAcp: async (requestId, optionId) => {
      const tabId = get().activeTabId;
      if (!tabId) return;
      const request = get().tabs[tabId]?.chat.pending.find((item) => item.requestId === requestId);
      try {
        await bridge.acpRespondPermission(tabId, requestId, optionId);
        dispatchLocal(tabId, { kind: "local_resolve", requestId });
        if (request && (optionId === null || request.acpOptions?.find((o) => o.optionId === optionId)?.kind.startsWith("reject"))) {
          dispatchLocal(tabId, { kind: "local_denied", toolUseId: request.toolUseId });
        }
      } catch (error) {
        notice(tabId, `无法回复权限请求：${errorText(error)}`);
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
        set({ extensions: await bridge.listExtensions(targetCwd) });
      } catch {
        // preserve existing extensions snapshot on transient errors
      }
    },

    checkAuth: async (cwd) => {
      try {
        const status = await bridge.cliAuthStatus(cwd);
        set({ authLoggedIn: status.loggedIn });
      } catch {
        set({ authLoggedIn: null });
      }
    },

    refreshProvider: async () => {
      try {
        const provider = await bridge.providerState();
        set((state) => {
          const synced = syncUntouchedTabsForProvider(state, provider, state.lastInit, false);
          return {
            provider,
            ...synced,
          };
        });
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
        notice(tabId, "模型来源已切换，下一条消息以新配置续接", "info");
      }
      set((state) => {
        const synced = syncUntouchedTabsForProvider(state, result.state, null, true);
        return {
          provider: result.state,
          authLoggedIn: null,
          lastInit: null,
          ...synced,
        };
      });
      return result;
    },

    restoreProvider: async () => {
      const stopped = await stopLiveTabs();
      const result = await bridge.providerRestore();
      for (const tabId of stopped) {
        notice(tabId, "模型来源已切换，下一条消息以新配置续接", "info");
      }
      set((state) => {
        const synced = syncUntouchedTabsForProvider(state, result.state, null, true);
        return {
          provider: result.state,
          authLoggedIn: null,
          lastInit: null,
          ...synced,
        };
      });
      return result;
    },

    newChat: (cwd) => {
      const state = get();
      const isReusable = (tab: TabState): boolean =>
        tab.cwd === cwd &&
        tab.harness === (state.settings.defaultHarness === "recent" ? recentHarness : state.settings.defaultHarness) &&
        !state.workspace.archivedIds.includes(tab.id) &&
        !tab.live &&
        !tab.chat.sessionId &&
        tab.chat.items.length === 0 &&
        !tab.startingPrompt &&
        tab.chat.status !== "starting" &&
        tab.chat.status !== "running" &&
        tab.injectedPrompts.length === 0 &&
        !tab.draft.trim() &&
        tab.attachments.length === 0 &&
        tab.images.length === 0;

      const activeCandidate = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
      const existing =
        (activeCandidate && isReusable(activeCandidate) ? activeCandidate : undefined) ??
        Object.values(state.tabs)
          .filter(isReusable)
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];

      if (existing) {
        const now = Date.now();
        set((prev) => ({
          activeTabId: existing.id,
          recentProjects: rememberProject(prev.recentProjects, cwd),
          ...withTab(prev, existing.id, (t) => ({ ...t, lastActiveAt: now, unread: false })),
          ...(prev.rightPanels[existing.id]?.fullscreen === true
            ? withPanels(prev, existing.id, (sidePanel, rightPanel) => ({
                sidePanel,
                rightPanel: { ...rightPanel, fullscreenMainActive: true },
              }))
            : {}),
        }));
        void get().refreshExtensions(cwd);
        if (!isAcp(existing.harness) && get().authLoggedIn === null && get().guard?.canLaunch) void get().checkAuth(cwd);
        return;
      }

      const id = newTabId();
      const defaults = defaultNewChatModelAndEffort(state);
      const tab = makeTab({ id, cwd }, state.settings, defaults);
      set((prev) => ({
        tabs: { ...prev.tabs, [id]: tab },
        activeTabId: id,
        recentProjects: rememberProject(prev.recentProjects, cwd),
      }));
      void get().refreshExtensions(cwd);
      if (!isAcp(tab.harness) && get().authLoggedIn === null && get().guard?.canLaunch) void get().checkAuth(cwd);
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
        get().showToast(`已创建 Worktree 空间 ${result.name}`, "info");
      }
      return result;
    },

    removeWorktreeSpace: async (space, opts) => {
      const state = get();
      for (const tab of Object.values(state.tabs)) {
        if (tab.cwd !== space.path) continue;
        const hasLiveSide = state.sideChats[tab.id]?.threads.some((t) => t.live) ?? false;
        if (tab.live || hasLiveSide || isAcp(tab.harness)) {
          if (!await get().stopProcess(tab.id) && isAcp(tab.harness)) {
            get().showToast("会话仍在退出，请稍后再删", "error");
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
        get().showToast(`已移除 Worktree 空间 ${space.name}`, "info");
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
      void get().refreshExtensions(clean || null);
    },

    openSession: async (summary) => {
      const existing = Object.values(get().tabs).find((tab) => tab.chat.sessionId === summary.id && tab.harness === summary.harness);
      if (existing) {
        get().selectTab(existing.id);
        return;
      }
      const openKey = `${summary.harness ?? "claude"}:${summary.id}`;
      if (openSessionInFlight.has(openKey)) return;
      openSessionInFlight.add(openKey);
      try {
        if (isAcp(summary.harness)) {
          const id = newTabId();
          const state = get();
          const tab = makeTab({ id, cwd: summary.cwd, title: summary.title, harness: summary.harness, acpConfig: {},
            chat: createChatState({ cwd: summary.cwd, sessionId: summary.id, harness: summary.harness }) }, state.settings);
          set((s) => ({ tabs: { ...s.tabs, [id]: tab }, activeTabId: id, recentProjects: rememberProject(s.recentProjects, summary.cwd) }));
          await startLiveProcess(id);
          return;
        }
        if (get().authLoggedIn === null && get().guard?.canLaunch) void get().checkAuth(summary.cwd);
        try {
          const loaded = await bridge.loadSession(summary.path);
          const id = newTabId();
          const cwd = loaded.cwd || summary.cwd;
          const state = get();
          const defaults = defaultNewChatModelAndEffort(state);
          const tab = makeTab({ id, cwd, title: summary.title, harness: "claude" }, state.settings, defaults);
          const chat = reduceChat(
            createChatState({ cwd }),
            { kind: "local_history", sessionId: loaded.sessionId, cwd, truncated: loaded.truncated, lines: loaded.lines },
            Date.now(),
          );
          set((state) => ({
            tabs: { ...state.tabs, [id]: { ...tab, chat, lastActiveAt: Date.now() } },
            activeTabId: id,
            recentProjects: rememberProject(state.recentProjects, cwd),
          }));
          void get().refreshExtensions(cwd);
        } catch (error) {
          const id = get().activeTabId;
          if (id) notice(id, `无法打开会话：${errorText(error)}`);
        }
      } finally {
        openSessionInFlight.delete(openKey);
      }
    },

    selectTab: (tabId) => {
      const target = get().tabs[tabId];
      set((state) => {
        const isAlreadyActive = state.activeTabId === tabId;
        const isFullscreen =
          state.rightPanels[tabId]?.open === true && state.rightPanels[tabId]?.fullscreen === true;
        return {
          activeTabId: tabId,
          ...withTab(state, tabId, (tab) => ({ ...tab, lastActiveAt: Date.now(), unread: false })),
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
        })),
      );
    },

    setDraftSegments: (segments) => {
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => ({
          ...tab,
          segments,
          draft: segmentsToPlainText(segments),
        })),
      );
    },

    addImages: (images) => {
      if (images.length === 0) return;
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => {
          const incoming: AttachmentItem[] = images.map((img, idx) => ({
            id: img.id,
            kind: "image",
            index: idx + 1,
            name: `图片 ${idx + 1}`,
            mediaType: img.mediaType,
            data: img.data,
          }));
          const attachments = normalizeAttachments(tab.attachments, incoming);
          return {
            ...tab,
            attachments,
            images: attachmentsToUserImages(attachments),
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
          };
        }),
      );
    },

    addFilePaths: async (paths) => {
      if (paths.length === 0) return;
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
        if (meta.isImage) {
          try {
            const img = await bridge.readImageFile(path);
            mediaType = img.mediaType;
            data = img.data;
          } catch {
            // keep path-based image attachment when local bytes cannot be read (e.g. browser preview)
          }
        }
        built.push({
          id: makeAttachmentId(),
          kind: meta.fileKind,
          index: 1,
          name: meta.name,
          path: meta.path,
          size: meta.size,
          mediaType,
          data,
        });
      }
      get().addAttachments(built);
    },

    removeAttachment: (attachmentId) => {
      set((state) =>
        withActiveOrWelcomeTab(state, (tab) => {
          const attachments = tab.attachments.filter((item) => item.id !== attachmentId);
          const segments = tab.segments.filter(
            (segment) => !(segment.type === "mention" && segment.attachmentId === attachmentId),
          );
          return {
            ...tab,
            attachments,
            images: attachmentsToUserImages(attachments),
            segments,
            draft: segmentsToPlainText(segments),
          };
        }),
      );
    },

    enqueuePrompt: (text, tabId) => {
      const targetId = tabId ?? get().activeTabId;
      const trimmed = text.trim();
      if (!targetId || !trimmed) return;
      set((state) =>
        withTab(state, targetId, (tab) => ({
          ...tab,
          queuedPrompts: appendQueuedPrompt(tab.queuedPrompts, trimmed),
        })),
      );
    },

    updateQueuedPrompt: (index, text, tabId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      set((state) =>
        withTab(state, targetId, (tab) => ({
          ...tab,
          queuedPrompts: editQueuedPrompt(tab.queuedPrompts, index, text),
        })),
      );
    },

    removeQueuedPrompt: (index, tabId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      set((state) =>
        withTab(state, targetId, (tab) => ({
          ...tab,
          queuedPrompts: removeQueuedPromptAt(tab.queuedPrompts, index),
        })),
      );
    },

    clearQueuedPrompts: (tabId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      set((state) =>
        withTab(state, targetId, (tab) => ({
          ...tab,
          queuedPrompts: [],
        })),
      );
    },

    steerPrompt: async (text, tabId) => {
      flushEvents();
      const targetId = tabId ?? get().activeTabId;
      const trimmed = text.trim();
      if (!targetId || !trimmed) return;
      const tab = get().tabs[targetId];
      if (!tab || !canLaunchTab(get(), tab)) return;

      const isBusy =
        tab.chat.status === "running" ||
        tab.chat.status === "starting" ||
        tab.chat.pending.length > 0 ||
        tab.injectedPrompts.length > 0;
      if (!isBusy) {
        await sendQueuedPrompt(targetId, trimmed, true);
        return;
      }

      if (isAcp(tab.harness)) {
        set((state) => withTab(state, targetId, (t) => ({ ...t, queuedPrompts: [trimmed, ...t.queuedPrompts] })));
        return;
      }

      if (!tab.live) {
        set((state) =>
          withTab(state, targetId, (t) => ({
            ...t,
            queuedPrompts: [trimmed, ...t.queuedPrompts],
          })),
        );
        return;
      }

      set((state) =>
        withTab(state, targetId, (t) => ({
          ...t,
          injectedPrompts: [...t.injectedPrompts, trimmed],
        })),
      );
      try {
        await bridge.sendUserMessage(targetId, trimmed, []);
        get().showToast("已发送至 Claude，将在当前步骤完成后生效", "info");
      } catch (error) {
        set((state) =>
          withTab(state, targetId, (t) => {
            const idx = t.injectedPrompts.lastIndexOf(trimmed);
            const nextInjected =
              idx >= 0
                ? [...t.injectedPrompts.slice(0, idx), ...t.injectedPrompts.slice(idx + 1)]
                : t.injectedPrompts;
            return {
              ...t,
              injectedPrompts: nextInjected,
              queuedPrompts: [trimmed, ...t.queuedPrompts],
            };
          }),
        );
        get().showToast(`无法发送消息：${errorText(error)}`, "error");
      }
    },

    sendQueuedNow: async (index, tabId) => {
      const targetId = tabId ?? get().activeTabId;
      if (!targetId) return;
      const beforeFlush = get().tabs[targetId];
      if (!beforeFlush || !canLaunchTab(get(), beforeFlush)) return;
      const desiredPrompt = beforeFlush.queuedPrompts[index];
      if (!desiredPrompt) return;

      flushEvents();

      const tab = get().tabs[targetId];
      if (!tab) return;
      const currentIndex =
        tab.queuedPrompts[index] === desiredPrompt
          ? index
          : tab.queuedPrompts.indexOf(desiredPrompt);
      if (currentIndex < 0) return;

      const taken = takeQueuedPromptAt(tab.queuedPrompts, currentIndex);
      if (!taken) return;
      set((state) =>
        withTab(state, targetId, (t) => ({
          ...t,
          queuedPrompts: removeQueuedPromptAt(t.queuedPrompts, currentIndex),
        })),
      );
      await get().steerPrompt(taken.prompt, targetId);
    },

    send: async () => {
      flushEvents();
      let state = get();
      let tabId = state.activeTabId;
      if (!tabId) {
        const welcome = state.welcomeTab;
        const trimmedWelcome = welcome.draft.trim();
        const isBtwWelcome = /^\/btw(?:\s|$)/.test(trimmedWelcome);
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
            get().showToast("请先选择一个项目文件夹", "warn");
            return;
          }
          get().addProject(picked);
          get().setWelcomeCwd(picked);
          targetCwd = picked;
        }
        const promotedId = promoteWelcomeTab(targetCwd);
        if (!promotedId) return;
        state = get();
        tabId = promotedId;
      }
      const tab = tabId ? state.tabs[tabId] : undefined;
      if (!tab || !tabId) return;

      const trimmedDraft = tab.draft.trim();
      const btwMatch = trimmedDraft.match(/^\/btw(?:\s+([\s\S]*))?$/);
      if (btwMatch) {
        const queryText = (btwMatch[1] ?? "").trim();
        set((current) => withTab(current, tabId, (t) => ({ ...t, draft: "", segments: [] })));
        get().openSideChat(tabId);
        if (queryText) {
          if (canLaunchTab(get(), tab)) {
            await get().sendSideChat(queryText, tabId);
          } else {
            get().setSideChatDraft(queryText, tabId);
          }
        }
        return;
      }
      if (isAcp(tab.harness) && /^\/(?:usage|rewind|fork)(?:\s|$)/.test(trimmedDraft)) {
        get().showToast("请使用 Helm 界面操作此功能", "warn");
        return;
      }

      const { text, images: payloadImages, displayText } = serializeDraftForSend(
        tab.segments,
        tab.attachments,
        tab.cwd,
      );
      if (!text && payloadImages.length === 0) return;
      if (!canLaunchTab(state, tab)) return;
      if (isAcp(tab.harness) && tab.chat.acp?.supportsImages === false && payloadImages.length > 0) {
        get().showToast("此运行环境不支持图片", "warn");
        return;
      }
      if (
        tab.chat.status === "running" ||
        tab.chat.status === "starting" ||
        tab.injectedPrompts.length > 0
      ) {
        if (text && payloadImages.length === 0) {
          set((current) =>
            withTab(current, tabId, (t) => ({
              ...t,
              draft: "",
              segments: [],
              attachments: [],
              images: [],
              queuedPrompts: appendQueuedPrompt(t.queuedPrompts, text),
            })),
          );
        }
        return;
      }
      if (tab.chat.pending.length > 0) return;

      const prevDraft = tab.draft;
      const prevSegments = tab.segments;
      const prevAttachments = tab.attachments;
      const prevImages = tab.images;
      const localImages = attachmentsToUserImages(prevAttachments);

      const optimisticPrompt = !tab.live ? (displayText || prevDraft.trim() || null) : null;

      set((current) =>
        withTab(current, tabId, (t) => ({
          ...t,
          draft: "",
          segments: [],
          attachments: [],
          images: [],
          lastError: false,
          startingPrompt: optimisticPrompt,
        })),
      );

      if (!tab.live) {
        const started = await startLiveProcess(tabId);
        if (!started) {
          set((current) =>
            withTab(current, tabId, (t) => ({
              ...t,
              draft: prevDraft,
              segments: prevSegments,
              attachments: prevAttachments,
              images: prevImages,
              startingPrompt: null,
            })),
          );
          return;
        }
      }
      const now = Date.now();
      set((current) =>
        withTab(current, tabId, (t) => ({
          ...t,
          startingPrompt: null,
          lastActiveAt: now,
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
      await triggerTurnStartCapture(tabId, displayText || text);
      try {
        if (isAcp(tab.harness)) await bridge.acpPrompt(tabId, text, payloadImages);
        else await bridge.sendUserMessage(tabId, text, payloadImages);
      } catch (error) {
        if (!(isAcp(tab.harness) && (error as { code?: string })?.code === "not_running")) {
          notice(tabId, `消息未发出：${errorText(error)}`);
        }
        dispatchLocal(tabId, { kind: "local_interrupt", active: false });
        dispatchLocal(tabId, { kind: "local_status", status: "idle" });
      }
    },

    stop: async () => {
      flushEvents();
      const tabId = get().activeTabId;
      if (!tabId) return;
      const tab = get().tabs[tabId];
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
          set((state) => withTab(state, tabId, (t) => ({ ...t, injectedPrompts: [] })));
        }
        dispatchLocal(tabId, { kind: "local_interrupt", active: false });
        return;
      }
      if (hadInjected && tab!.chat.status === "idle" && tab!.chat.pending.length === 0) {
        set((state) => withTab(state, tabId, (t) => ({ ...t, injectedPrompts: [] })));
      }
      dispatchLocal(tabId, { kind: "local_interrupt", active: true });
      try {
        if (tab && isAcp(tab.harness)) await bridge.acpCancel(tabId);
        else await bridge.interrupt(tabId);
      } catch (error) {
        dispatchLocal(tabId, { kind: "local_interrupt", active: false });
        notice(tabId, `无法中断：${errorText(error)}`);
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
        notice(tabId, `无法切换权限模式：${errorText(error)}`);
      }
    },

    setModel: async (model) => {
      const tabId = get().activeTabId;
      if (!tabId) {
        set((state) => {
          const currentTab = state.welcomeTab;
          const nextTab: TabState = { ...currentTab, model, modelTouched: true };
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model,
              effort: currentTab.effort,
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
        const nextTab: TabState = { ...currentTab, model, modelTouched: true };
        const tabs = { ...state.tabs, [tabId]: nextTab };
        if (isUntouchedNewChat(currentTab)) {
          const sourceKey = providerSourceKey(state.provider);
          const recentModelPrefs = {
            ...state.recentModelPrefs,
            [sourceKey]: {
              model,
              effort: currentTab.effort,
              updatedAtMs: Date.now(),
            },
          };
          saveRecentModelPrefs(recentModelPrefs);
          return { tabs, recentModelPrefs };
        }
        return { tabs };
      });
      if (get().tabs[tabId]?.live) {
        try {
          await bridge.setModel(tabId, model);
        } catch (error) {
          notice(tabId, `无法切换模型：${errorText(error)}`);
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
            ...t,
            live: false,
            queuedPrompts:
              t.injectedPrompts.length > 0
                ? [...t.injectedPrompts, ...t.queuedPrompts]
                : t.queuedPrompts,
            injectedPrompts: [],
          })),
        );
        notice(tabId, "思考强度将在下一条消息生效（会话以 --resume 续接）", "info");
      }
    },

    respond: async (requestId, decision, remember) => {
      const tabId = get().activeTabId;
      if (!tabId) return;
      const request = get().tabs[tabId]?.chat.pending.find((item) => item.requestId === requestId);
      try {
        await bridge.respondPermission(tabId, requestId, decision, remember);
        dispatchLocal(tabId, { kind: "local_resolve", requestId });
        if (decision.behavior === "deny" && request) {
          dispatchLocal(tabId, { kind: "local_denied", toolUseId: request.toolUseId });
        }
      } catch (error) {
        notice(tabId, `无法回复权限请求：${errorText(error)}`);
      }
    },

    updateSettings: (patch) => {
      const next = { ...get().settings, ...patch };
      saveSettings(next);
      set({ settings: next });
      if (patch.theme) applyTheme(patch.theme);
    },

    setSettingsOpen: (open, section) => {
      set({ settingsOpen: open, ...(open ? { settingsSection: section ?? "general" } : {}) });
      if (open) void get().refreshHarnessStatus();
    },

    notify: (text, level = "error") => {
      const tabId = get().activeTabId;
      if (tabId) notice(tabId, text, level);
    },

    showToast: (text, level = "info") => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      const id = ++toastSeq;
      set({ toast: { id, text: trimmed, level } });
      toastTimer = setTimeout(() => {
        toastTimer = null;
        set((state) => (state.toast?.id === id ? { toast: null } : {}));
      }, 2600);
    },

    dismissToast: () => {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      set({ toast: null });
    },

    stopProcess: async (tabId) => {
      const acp = isAcp(get().tabs[tabId]?.harness ?? "claude");
      let stopped = true;
      const panel = get().sideChats[tabId];
      if (panel) {
        const liveThreads = panel.threads.filter((t) => t.live || (acp && t.acpSessionId));
        for (const thread of liveThreads) {
          dispatchSideChatLocal(tabId, thread.id, { kind: "local_status", status: "exited" });
          set((state) => withSideChatThread(state, tabId, thread.id, (t) => ({ ...t, live: false, startToken: undefined, acpReady: false, acpWaitingPrompt: false })));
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
          ...tab,
          live: false,
          startingPrompt: null,
          queuedPrompts:
            tab.injectedPrompts.length > 0
              ? [...tab.injectedPrompts, ...tab.queuedPrompts]
              : tab.queuedPrompts,
          injectedPrompts: [],
        })),
      );
      try {
        if (acp) {
          if (!await bridge.acpStopWait(tabId)) stopped = false;
        } else await bridge.stopSession(tabId);
      } catch (error) {
        stopped = false;
        notice(tabId, `无法结束进程：${errorText(error)}`);
      }
      return stopped;
    },

    toggleSideChat: (tabId) => {
      get().toggleRightPanel(tabId);
    },

    openSideChat: (tabId) => {
      let mainId = tabId ?? get().activeTabId;
      if (mainId === WELCOME_TAB_ID || !mainId) {
        const promotedId = promoteWelcomeTab();
        if (!promotedId) {
          get().showToast("请先选择一个项目文件夹", "warn");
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
          const thread = makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), mainTab.harness);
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
      if (!mainId || !mainTab) return null;
      const existing = get().sideChats[mainId];
      const existingThreads = existing ? existing.threads : [];
      const thread = makeSideChatThread(mainTab.cwd, nextSideChatIndex(existingThreads), mainTab.harness);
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
    },

    setSideChatDraft: (text, tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId || !get().tabs[mainId]) return;
      set((state) => withSideChatThread(state, mainId, threadId, (t) => ({ ...t, draft: text })));
    },

    sendSideChat: async (promptOverride, tabId, threadId) => {
      const state = get();
      const mainId = tabId ?? state.activeTabId;
      const mainTab = mainId ? state.tabs[mainId] : undefined;
      if (!mainId || !mainTab) return;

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
      if (!targetThread) return;

      const resolvedThreadId = targetThread.id;
      const prompt = (promptOverride ?? targetThread.draft).trim();
      if (!prompt) return;
      if (!canLaunchTab(get(), mainTab)) return;
      if (isAcp(mainTab.harness) && /^\/(?:btw|usage|rewind|fork)(?:\s|$)/.test(prompt)) {
        get().showToast("请使用 Helm 界面操作此功能", "warn");
        return;
      }
      if (targetThread.chat.status === "running" || targetThread.chat.status === "starting") return;

      const prevDraft = targetThread.draft;
      const prevTitle = targetThread.title;
      const snippet = prompt.replace(/\s+/g, " ").trim().slice(0, 18);
      const nextTitle = isDefaultSideChatTitle(targetThread.title) && snippet ? snippet : targetThread.title;

      set((current) =>
        withPanels(current, mainId, (sp, rp) => {
          const nextThreads = sp.threads.map((t) =>
            t.id === resolvedThreadId
              ? {
                  ...t,
                  title: nextTitle,
                  draft: promptOverride !== undefined ? t.draft : "",
                }
              : t,
          );
          const matchingRt = rp.tabs.find((rt) => rt.kind === "side_chat" && rt.threadId === resolvedThreadId);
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
      const latestThread = get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
      if (!latestThread?.live) {
        const token = ++sideStartSeq;
        const currentThread = () => get().sideChats[mainId]?.threads.find((t) => t.id === resolvedThreadId);
        const stillStarting = () => currentThread()?.live === true && currentThread()?.startToken === token;
        dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "starting" });
        set((current) =>
          withSideChatThread(current, mainId, resolvedThreadId, (t) => ({ ...t, live: true, startToken: token, acpReady: false })),
        );
        try {
          if (isAcp(mainTab.harness)) {
            const previousAttach = sideAttachInFlight.get(btwTabId);
            if (previousAttach) {
              await previousAttach.catch(() => undefined);
              if (!stillStarting()) return;
            }
            let forkId = latestThread?.acpSessionId;
            if (!forkId && mainTab.chat.sessionId) {
              forkId = await bridge.acpForkSession(mainTab.harness, mainTab.chat.sessionId, mainTab.cwd);
              rememberSideSession(forkId);
              if (!stillStarting()) {
                await deleteSideSession(mainTab.harness, forkId);
                return;
              }
              set((current) => withSideChatThread(current, mainId, resolvedThreadId, (t) => ({ ...t, acpSessionId: forkId })));
            }
            if (!stillStarting()) return;
            const attach = (async () => {
              const mainCatalog = useApp.getState().harnessCatalog[mainTab.harness];
              const mainModelOpt = mainCatalog?.configOptions.find((o) => (o.category ?? o.id) === "model");
              const mainModelVal = mainTab.acpConfig[mainModelOpt?.id ?? "model"] ?? mainModelOpt?.currentValue;
              const mainModelChoice = mainModelOpt?.options.find((o) => o.value === mainModelVal);
              const mainThoughtLevels = findModelThoughtLevels({
                modelValue: mainModelVal,
                modelName: mainModelChoice?.name,
                modelCapabilities: mainCatalog?.modelCapabilities,
                thoughtLevelsByModel: mainCatalog?.thoughtLevelsByModel,
              });
              await bridge.acpStart({
                tabId: btwTabId, harness: mainTab.harness, cwd: mainTab.cwd,
                resumeSessionId: forkId ?? null, resumeWithoutReplay: Boolean(forkId),
                initialConfig: orderAcpInitialConfig(mainTab.acpConfig, mainThoughtLevels),
              });
              if (!stillStarting()) {
                if (!currentThread() && sideStopFailed.has(btwTabId)) throw new Error("会话仍在退出，请稍后再删");
                if (!await stopSideProcessAndWait(btwTabId)) throw new Error("会话仍在退出，请稍后再删");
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
              model: mainTab.model === "default" ? null : mainTab.model,
              effort: null,
              mode: "default",
              resumeSessionId: mainTab.chat.sessionId ?? null,
              forkSession: Boolean(mainTab.chat.sessionId),
              noSessionPersistence: true,
              disableTools: true,
              disableSlashCommands: true,
              strictMcpConfig: true,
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
                withPanels(current, mainId, (sp, rp) => ({
                  sidePanel: {
                    ...sp,
                    threads: sp.threads.map((t) =>
                      t.id === resolvedThreadId
                        ? {
                            ...t,
                            live: false,
                            startToken: undefined,
                            title: prevTitle,
                            draft: promptOverride !== undefined ? t.draft : prevDraft,
                          }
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
                })),
              );
              return;
            }
          }
        } catch (error) {
          settleSideInitWaiter(btwTabId, "cancelled", token);
          if (!currentThread() || !stillStarting()) return;
          set((current) =>
            withPanels(current, mainId, (sp, rp) => ({
              sidePanel: {
                ...sp,
                threads: sp.threads.map((t) =>
                  t.id === resolvedThreadId
                    ? {
                        ...t,
                        live: false, startToken: undefined,
                        title: prevTitle,
                        draft: promptOverride !== undefined ? t.draft : prevDraft,
                      }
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
            })),
          );
          dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "idle" });
          dispatchSideChatLocal(mainId, resolvedThreadId, {
            kind: "local_notice",
            level: "error",
            text: isAcp(mainTab.harness) ? `无法开启侧边聊天：${errorText(error)}` : startFailureText(error),
          });
          return;
        }
      }

      set((current) => withSideChatThread(current, mainId, resolvedThreadId, (thread) => {
        const chat = reduceChat(thread.chat, { kind: "local_user", text: prompt, images: [], timestamp: Date.now() }, Date.now());
        const waiting = isAcp(mainTab.harness) && !thread.acpReady;
        return { ...thread, acpWaitingPrompt: waiting, chat: waiting ? { ...chat, status: "starting" } : chat };
      }));
      try {
        if (isAcp(mainTab.harness)) await bridge.acpPrompt(btwTabId, prompt, []);
        else await bridge.sendUserMessage(btwTabId, prompt, []);
      } catch (error) {
        if (!get().sideChats[mainId]?.threads.some((thread) => thread.id === resolvedThreadId && thread.live)) return;
        dispatchSideChatLocal(mainId, resolvedThreadId, {
          kind: "local_notice",
          level: "error",
          text: `消息未发出：${errorText(error)}`,
        });
        dispatchSideChatLocal(mainId, resolvedThreadId, { kind: "local_status", status: "idle" });
      }
    },

    stopSideChat: async (tabId, threadId) => {
      const mainId = tabId ?? get().activeTabId;
      if (!mainId) return;
      const panel = get().sideChats[mainId];
      if (!panel) return;
      const targetId = threadId ?? panel.activeId;
      const thread = panel.threads.find((t) => t.id === targetId);
      if (!thread?.live) return;
      const btwTabId = sideChatProcessId(mainId, thread.id);
      if (thread.chat.status === "running" && (!isAcp(get().tabs[mainId]?.harness ?? "claude") || thread.acpReady)) {
        dispatchSideChatLocal(mainId, thread.id, { kind: "local_interrupt", active: true });
        try {
          if (isAcp(get().tabs[mainId]?.harness ?? "claude")) await bridge.acpCancel(btwTabId);
          else await bridge.interrupt(btwTabId);
        } catch (error) {
          dispatchSideChatLocal(mainId, thread.id, { kind: "local_interrupt", active: false });
          dispatchSideChatLocal(mainId, thread.id, {
            kind: "local_notice",
            level: "error",
            text: `无法中断：${errorText(error)}`,
          });
        }
        return;
      }
      dispatchSideChatLocal(mainId, thread.id, { kind: "local_status", status: "exited" });
      settleSideInitWaiter(btwTabId, "cancelled");
      set((state) => withSideChatThread(state, mainId, thread.id, (t) => ({ ...t, live: false, startToken: undefined, acpReady: false, acpWaitingPrompt: false })));
      try {
        if (isAcp(get().tabs[mainId]?.harness ?? "claude")) await stopSideProcessAndWait(btwTabId);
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
                    draft: "",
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
            return openWorkbenchTab(sidePanel, rightPanel, kind, targetLauncher, false);
          }

          const thread = makeSideChatThread(cwd, nextSideChatIndex(sidePanel.threads), mainTab.harness);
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
              ...(filePath || turnKey || source || scopeHint
                ? {
                    reviewRevealRequest: {
                      ...(filePath ? { filePath } : {}),
                      ...(turnKey ? { turnKey } : {}),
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
        get().showToast("未找到对应的来源会话", "warn");
        return false;
      }

      const resolvedTabId = targetTab.id;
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
      const mainId = opts?.tabId ?? get().activeTabId;
      const mainTab = mainId ? get().tabs[mainId] : undefined;
      if (!mainId || !mainTab || !mainTab.cwd) {
        get().showToast("当前会话未关联工作区目录", "warn");
        return false;
      }
      const initialCwd = mainTab.cwd;

      let relPath: string | null = null;
      let line = opts?.line;
      let endLine = opts?.endLine;

      if (opts?.knownRelative) {
        relPath = rawPath.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
      } else {
        const resolved = await resolveWorkspaceFileRef(
          bridge,
          mainTab.cwd,
          rawPath,
          opts?.line,
          opts?.endLine,
        );
        if (resolved) {
          relPath = resolved.relPath;
          line = resolved.line;
          endLine = resolved.endLine;
        }
      }

      const current = get();
      if (current.tabs[mainId]?.cwd !== initialCwd) return false;
      if (
        opts?.rightTabId &&
        !current.rightPanels[mainId]?.tabs.some((t) => t.kind === "files" && t.id === opts.rightTabId)
      ) {
        return false;
      }

      if (!relPath) {
        get().showToast(`工作区中未找到文件：${rawPath}`, "warn");
        return false;
      }

      const seq = ++fileRevealSeq;
      const request: FileRevealRequest = {
        path: relPath,
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(opts?.fromTree ? { fromTree: true } : {}),
        seq,
      };

      set((state) =>
        withPanels(state, mainId, (sidePanel, rightPanel) => {
          const opened =
            opts?.rightTabId && !opts.newTab
              ? { sidePanel, rightPanel }
              : openWorkbenchTab(sidePanel, rightPanel, "files", undefined, !opts?.newTab);
          const targetId = opts?.newTab
            ? opened.rightPanel.activeId
            : opts?.rightTabId ?? opened.rightPanel.activeId;
          return {
            ...opened,
            rightPanel: {
              ...opened.rightPanel,
              tabs: opened.rightPanel.tabs.map((rt) => {
                if (
                  opts?.newTab &&
                  rt.id === opts.rightTabId &&
                  opts.restoreSourceFile &&
                  rt.fileRevealRequest?.fromTree &&
                  rt.fileRevealRequest.seq === opts.restoreSourceFile.expectedSeq
                ) {
                  const prior = opts.restoreSourceFile.request;
                  return {
                    ...rt,
                    title: prior
                      ? formatDisplayPath(prior.path).fileName
                      : WORKBENCH_TAB_DEFAULTS.files.title,
                    fileRevealRequest: prior,
                  };
                }
                return rt.id === targetId
                  ? {
                      ...rt,
                      title: formatDisplayPath(request.path).fileName,
                      fileRevealRequest: request,
                    }
                  : rt;
              }),
            },
          };
        }),
      );
      return true;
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

      if (targetTab.kind === "side_chat" && targetTab.threadId) {
        const thread = current.sidePanel.threads.find((t) => t.id === targetTab.threadId);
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
      const clamped = Math.round(Math.max(220, Math.min(640, width)));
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
          };
        }),
      );
    },

    generateCommitMessage: async (params) => {
      const state = get();
      const sourceTab = params.tabId ? state.tabs[params.tabId] : state.activeTabId ? state.tabs[state.activeTabId] : undefined;
      if (sourceTab && isAcp(sourceTab.harness)) throw new Error("此运行环境不支持生成提交信息");
      if (!state.guard?.canLaunch) {
        throw new Error(
          state.guard?.reachable
            ? `Guard 闸门未开放${state.guard.reason ? `：${state.guard.reason}` : ""}`
            : "ClaudeGuard 未连接，无法生成提交信息",
        );
      }
      if (params.signal?.aborted) {
        throw createAbortError();
      }

      const tab = params.tabId ? state.tabs[params.tabId] : undefined;
      const models = resolveCatalogModels({
        tabInit: tab?.chat.init,
        lastInit: state.lastInit,
        initModelCache: state.initModelCache,
        provider: state.provider,
      });
      const { model, effort } = resolveCommitGenModel(
        models,
        params.model !== undefined ? params.model : (tab?.model ?? null),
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
          if (sid) observedSessionId = sid;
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
          void bridge
            .respondPermission(
              ephemeralTabId,
              event.requestId,
              {
                behavior: "deny",
                message: "Commit message generation is text-only; use the provided diff only.",
              },
              false,
            )
            .catch(() => undefined);
          return;
        }

        localChat = reduceChat(localChat, event, Date.now());
        if (localChat.sessionId) {
          observedSessionId = localChat.sessionId;
        }

        if (event.kind === "control_error") {
          finishReject(new Error(event.error || "临时会话控制指令失败"));
          return;
        }

        if (event.kind === "cli" && event.value.type === "result") {
          if (localChat.authRequired) {
            finishReject(new Error("Claude 未登录，请先在终端完成登录后再生成提交信息"));
            return;
          }
          const resultText =
            typeof event.value.result === "string" ? event.value.result.trim() : "";
          const assistantText = extractFinalAssistantText(localChat);
          if (event.value.is_error === true) {
            const detail = resultText || assistantText || localChat.stderrTail.at(-1) || "模型返回错误";
            finishReject(new Error(detail));
            return;
          }
          const raw = assistantText || resultText;
          if (!raw.trim()) {
            finishReject(new Error("模型未返回可用的提交信息"));
            return;
          }
          finishResolve(raw);
          return;
        }

        if (event.kind === "exit") {
          if (localChat.authRequired) {
            finishReject(new Error("Claude 未登录，请先在终端完成登录后再生成提交信息"));
            return;
          }
          const assistantText = extractFinalAssistantText(localChat);
          if (event.code === 0 && assistantText) {
            finishResolve(assistantText);
            return;
          }
          const detail =
            localChat.stderrTail.at(-1) ||
            `临时生成会话异常退出（退出码 ${event.code ?? "未知"}）`;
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
          finishReject(new Error("生成提交信息超时，请重试"));
        }, timeoutMs);

        activeEphemeralProcesses.add(ephemeralTabId);
        startAttempted = true;
        await bridge.startSession({
          tabId: ephemeralTabId,
          cwd: params.cwd,
          model,
          effort,
          // Not `plan`. Plan mode tells the model to end its turn with ExitPlanMode while
          // `disableTools` has removed every tool, so it deliberates over that conflict instead of
          // answering. With no tools there is nothing left for plan mode to restrict.
          mode: "default",
          resumeSessionId: null,
          // Nothing of this session is kept: no transcript on disk, no slash commands, no MCP
          // servers, no tools, so it can only answer from the prompt.
          noSessionPersistence: true,
          disableTools: true,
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
          throw new Error("未能提取到有效的提交信息");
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
        if (observedSessionId) {
          await bridge.deleteSession(observedSessionId).catch(() => undefined);
        }
      }
    },

    forkAcpSession: async (tabId) => {
      if (forkInFlight.has(tabId)) return;
      const tab = get().tabs[tabId];
      if (!tab || !isAcp(tab.harness) || !tab.chat.sessionId ||
        tab.chat.status === "running" || tab.chat.status === "starting") return;
      forkInFlight.add(tabId);
      set((state) => ({ forkingTabs: { ...state.forkingTabs, [tabId]: "__acp__" } }));
      try {
        const id = await bridge.acpForkSession(tab.harness, tab.chat.sessionId, tab.cwd);
        const title = `${tab.title ?? firstUserTitle(tab) ?? tab.projectName}（分叉）`;
        get().renameSession(id, title);
        await get().openSession({ harness: tab.harness, id, cwd: tab.cwd, path: "",
          projectName: tab.projectName, title, modifiedAtMs: Date.now() });
        scheduleAcpList(true);
      } catch (error) {
        notice(tabId, `无法分叉会话：${errorText(error)}`);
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
      if (forkInFlight.has(tabId)) return;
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
        const forkTitle = `${baseTitle} (分叉)`;
        const newId = newTabId();

        if (tab.chat.sessionId) {
          try {
            const loaded = await bridge.forkSession(tab.chat.sessionId, targetUuid);
            const cwd = loaded.cwd || tab.cwd;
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
            set((state) => ({
              tabs: { ...state.tabs, [newId]: { ...forkedTab, chat, lastActiveAt: Date.now() } },
              activeTabId: newId,
              recentProjects: rememberProject(state.recentProjects, cwd),
            }));
            scheduleSessionRefresh();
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
        set((state) => ({
          tabs: { ...state.tabs, [newId]: forkedTab },
          activeTabId: newId,
          recentProjects: rememberProject(state.recentProjects, tab.cwd),
        }));
        get().showToast("已从当前对话创建分叉会话", "info");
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
      if (!tab || isAcp(tab.harness)) return;
      const itemIndex = tab.chat.items.findIndex((item) => item.id === itemId);
      if (itemIndex < 0) return;
      const item = tab.chat.items[itemIndex];
      if (item.kind !== "user") return;

      recallInFlight.add(tabId);
      set((state) => ({ recallingTabs: { ...state.recallingTabs, [tabId]: itemId } }));
      try {
        const userTurnIndex = tab.chat.items.slice(0, itemIndex).filter((entry) => entry.kind === "user").length;
        const hasLiveSideChat = Boolean(get().sideChats[tabId]?.threads.some((t) => t.live));
        if (tab.live || hasLiveSideChat) {
          await get().stopProcess(tabId);
        }

        let nextSessionId: string | undefined = tab.chat.sessionId;
        if (tab.chat.sessionId) {
          try {
            const rewound = await bridge.rewindSession(tab.chat.sessionId, item.uuid ?? null, userTurnIndex);
            nextSessionId = rewound.sessionId ?? undefined;
          } catch {
            nextSessionId = userTurnIndex === 0 ? undefined : tab.chat.sessionId;
          }
        }

        dispatchLocal(tabId, { kind: "local_rewind", beforeItemId: itemId, sessionId: nextSessionId });

        const restoredAttachments = item.attachments ?? imagesToAttachments(item.images);
        const restoredSegments = item.segments ?? textToSegments(item.text);
        const restoredDraft = segmentsToPlainText(restoredSegments);
        const restoredImages = attachmentsToUserImages(restoredAttachments);

        set((state) =>
          withTab(state, tabId, (t) => ({
            ...t,
            draft: restoredDraft,
            segments: restoredSegments,
            attachments: restoredAttachments,
            images: restoredImages,
            lastError: false,
          })),
        );

        get().showToast("已撤回消息并放回输入框，可编辑后重新发送", "info");
        if (tab.chat.sessionId) {
          scheduleSessionRefresh();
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

    toggleArchive: (key) => updateWorkspace((w) => ({ ...w, archivedIds: toggleInList(w.archivedIds, key) })),

    deleteArchivedSession: (key) => deleteArchivedOne(key, false),

    deleteAllArchivedSessions: async () => {
      const archived = [...get().workspace.archivedIds];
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
          if (get().toast?.text === "会话仍在退出，请稍后再删") waitingForExit = true;
        }
      }
      if (waitingForExit) {
        get().showToast("会话仍在退出，请稍后再删", "error");
      } else if (failed > 0 && deleted > 0) {
        get().showToast(`已删除 ${deleted} 个已归档会话，${failed} 个删除失败`, "warn");
      } else if (failed > 0) {
        get().showToast(`清空已归档会话失败（${failed} 个未能删除）`, "warn");
      } else if (deleted > 0) {
        get().showToast(`已删除 ${deleted} 个已归档会话`, "info");
      }
      return deleted;
    },

    addProject: (cwd) =>
      updateWorkspace((w) => ({
        ...w,
        managedProjects: w.managedProjects.includes(cwd) ? w.managedProjects : [...w.managedProjects, cwd],
      })),

    removeProject: (cwd) =>
      updateWorkspace((w) => ({
        ...w,
        managedProjects: w.managedProjects.filter((item) => item !== cwd),
      })),

    renameSession: (key, title) => {
      const trimmed = title.trim();
      updateWorkspace((w) => {
        const nextAliases = { ...w.sessionAliases };
        if (trimmed) nextAliases[key] = trimmed;
        else delete nextAliases[key];
        return { ...w, sessionAliases: nextAliases };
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
      if (sessionId && trimmed && harness !== "antigravity") {
        void bridge.renameSession(sessionId, trimmed).then(() => {
          scheduleSessionRefresh();
        }).catch(() => undefined);
      }
    },

    setSidebarTab: (sidebarTab) => updateWorkspace((w) => ({ ...w, sidebarTab })),

    setSidebarView: (sidebarView) => updateWorkspace((w) => ({ ...w, sidebarView })),

    setSidebarSort: (sidebarSort) => updateWorkspace((w) => ({ ...w, sidebarSort })),

    toggleSidebarCollapsed: () => updateWorkspace((w) => ({ ...w, sidebarCollapsed: !w.sidebarCollapsed })),

    toggleProjectCollapsed: (cwd) =>
      updateWorkspace((w) => ({ ...w, collapsedProjects: toggleInList(w.collapsedProjects, cwd) })),

    moveSessionOrder: (fromKey, toKey) => {
      if (fromKey === toKey) return;
      updateWorkspace((w) => {
        const order = [...w.manualOrder];
        if (!order.includes(fromKey)) order.push(fromKey);
        if (!order.includes(toKey)) order.push(toKey);
        const fromIndex = order.indexOf(fromKey);
        const toIndex = order.indexOf(toKey);
        if (fromIndex < 0 || toIndex < 0) return w;
        order.splice(fromIndex, 1);
        order.splice(toIndex, 0, fromKey);
        return { ...w, manualOrder: order };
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

async function startLiveProcess(tabId: string): Promise<boolean> {
  const state = useApp.getState();
  const tab = state.tabs[tabId];
  if (!tab) return false;
  if (liveTabs(state).length >= MAX_LIVE_PROCESSES) {
    const idle = liveTabs(state)
      .filter((candidate) => candidate.id !== tabId &&
        candidate.chat.status !== "running" && candidate.chat.status !== "starting" &&
        !candidate.chat.shellTasks.some((task) => task.backgrounded))
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
    if (!idle) {
      notice(tabId, `已有 ${MAX_LIVE_PROCESSES} 个运行中的会话，请先停止其中一个`);
      return false;
    }
    dispatchLocal(idle.id, { kind: "local_status", status: "exited" });
    await bridge.stopSession(idle.id);
    useApp.setState((s) => withTab(s, idle.id, (t) => ({ ...t, live: false })));
  }
  if (isAcp(tab.harness) && tab.chat.sessionId) dispatchLocal(tabId, { kind: "local_acp_replay" });
  if (!isAcp(tab.harness)) dispatchLocal(tabId, { kind: "local_mode", mode: tab.mode });
  dispatchLocal(tabId, { kind: "local_status", status: "starting" });
  useApp.setState((s) => withTab(s, tabId, (t) => ({ ...t, live: true })));
  try {
    if (isAcp(tab.harness)) {
      const catalog = useApp.getState().harnessCatalog[tab.harness];
      const modelOpt = catalog?.configOptions.find((o) => (o.category ?? o.id) === "model");
      const modeOpt = catalog?.configOptions.find((o) => (o.category ?? o.id) === "mode");
      const selectedModel = tab.acpConfig[modelOpt?.id ?? "model"] ?? modelOpt?.currentValue;
      const modelChoice = modelOpt?.options.find((o) => o.value === selectedModel);
      const supportedLevels = findModelThoughtLevels({
        modelValue: selectedModel,
        modelName: modelChoice?.name,
        modelCapabilities: catalog?.modelCapabilities,
        thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
      });
      const dangerouslySkipPermissions =
        tab.acpConfig[modeOpt?.id ?? "mode"] === ACP_TURBO_MODE;
      useApp.setState((s) =>
        withTab(s, tabId, (t) => ({ ...t, acpSkipPermissions: dangerouslySkipPermissions })),
      );
      await bridge.acpStart({
        tabId,
        harness: tab.harness,
        cwd: tab.cwd,
        resumeSessionId: tab.chat.sessionId ?? null,
        ...(dangerouslySkipPermissions ? { dangerouslySkipPermissions: true } : {}),
        initialConfig: orderAcpInitialConfig(tab.acpConfig, supportedLevels),
      });
    } else await bridge.startSession({
      tabId,
      cwd: tab.cwd,
      model: tab.model === "default" ? null : tab.model,
      effort: tab.effort,
      mode: tab.mode,
      resumeSessionId: tab.chat.sessionId ?? null,
      forwardSubagentText: true,
      promptSuggestions: state.settings.promptSuggestions,
      sessionName: tab.title,
    });
    return true;
  } catch (error) {
    restoreInjectedPromptsToQueue(tabId);
    useApp.setState((s) => withTab(s, tabId, (t) => {
      if (!isAcp(t.harness) || !t.chat.acp?.replay) return { ...t, live: false };
      const { replay: _replay, ...acp } = t.chat.acp;
      return { ...t, live: false, chat: { ...t.chat, acp } };
    }));
    dispatchLocal(tabId, { kind: "local_interrupt", active: false });
    dispatchLocal(tabId, { kind: "local_status", status: "idle" });
    notice(tabId, isAcp(tab.harness)
      ? ((error as { code?: string })?.code === "harness_missing" ? errorText(error) : `无法启动 ${harnessLabel(tab.harness)}：${errorText(error)}`)
      : startFailureText(error));
    return false;
  }
}

function startFailureText(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === "gate_closed") return `Guard 闸门关闭，未启动 Claude：${errorText(error)}`;
  if (code === "guard_unreachable") return `ClaudeGuard 不可用，未启动 Claude：${errorText(error)}`;
  if (code === "claude_not_found") return errorText(error);
  return `无法启动 Claude：${errorText(error)}`;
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
): Promise<void> {
  const state = useApp.getState();
  const tab = state.tabs[tabId];
  if (!tab) return;
  if (isAcp(tab.harness) && /^\/(?:btw|usage|rewind|fork)(?:\s|$)/.test(prompt.trim())) {
    notice(tabId, "请使用 Helm 界面操作此功能", "warn");
    return;
  }
  if (
    !canLaunchTab(state, tab) ||
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.chat.pending.length > 0 ||
    tab.injectedPrompts.length > 0
  ) {
    if (restoreOnBusy) {
      useApp.setState((current) =>
        withTab(current, tabId, (t) => ({
          ...t,
          queuedPrompts: [prompt, ...t.queuedPrompts],
        })),
      );
    }
    return;
  }

  if (!tab.live) {
    useApp.setState((current) => withTab(current, tabId, (t) => ({ ...t, startingPrompt: prompt })));
    const started = await startLiveProcess(tabId);
    if (!started) {
      useApp.setState((current) =>
        withTab(current, tabId, (t) => ({
          ...t,
          startingPrompt: null,
          queuedPrompts: [prompt, ...t.queuedPrompts],
        })),
      );
      return;
    }
  }
  const now = Date.now();
  useApp.setState((current) =>
    withTab(current, tabId, (t) => ({
      ...t,
      startingPrompt: null,
      lastActiveAt: now,
      lastError: false,
      chat: reduceChat(
        t.chat,
        {
          kind: "local_user",
          text: prompt,
          images: [],
          timestamp: now,
        },
        now,
      ),
    })),
  );
  await triggerTurnStartCapture(tabId, prompt);
  try {
    if (isAcp(tab.harness)) await bridge.acpPrompt(tabId, prompt, []);
    else await bridge.sendUserMessage(tabId, prompt, []);
  } catch (error) {
    notice(tabId, `排队消息未发出：${errorText(error)}`);
    dispatchLocal(tabId, { kind: "local_interrupt", active: false });
    dispatchLocal(tabId, { kind: "local_status", status: "idle" });
  }
}
