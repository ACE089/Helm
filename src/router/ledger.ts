import { create } from "zustand";
import type { TabState } from "../app-store";
import { normalizeAttachments, normalizeQuotedText, resolveQueuedItemIndex, type AttachmentItem } from "../chat/composer-model";
import { reconcileQueueEdits } from "../chat/queue-edits";
import type { HarnessId } from "../harness";
import type { ScheduleRule } from "../schedule";
import { msg } from "../locale";
import type { ChatState, UserImage } from "../chat/types";
import type { TitleSuggestion } from "./titles";
import { recentSteps } from "../tasks";
import { safeText } from "./catalog";

export const ROUTER_QUEUE_ID = "router";

export type RouterQuote = {
  id: string;
  text: string;
};

export type QueuedRouterItem = {
  id: string;
  prompt: string;
  attachments: AttachmentItem[];
  scheduleOnly?: boolean;
};

export type SteeredPrompt = {
  id: string;
  at: number;
  prompt: string;
  images?: UserImage[];
  imageDelivery?: "sending" | "sent";
  beforeAnswer?: string;
};

export type SessionBoundaryReason = "new" | "agent" | "idle" | "context" | "memory" | "upgrade";

export type Reference = {
  id: string;
  harness: HarnessId;
  title: string;
  cwd: string;
  tabId?: string;
  nativeId?: string;
  turnIndex?: number;
};
export const jobLabels = {
  waiting: "等待启动", queued: "排队中", running: "运行中", pending: "待处理",
  done: "已返回", error: "异常", stopped: "已中断", cancelled: "已取消", removed: "会话已移除",
};
export type Job = Reference & {
  operation: string;
  message: string;
  imageCount?: number;
  status: keyof typeof jobLabels;
  result?: string;
  endedAt?: number;
};
export type DispatchProposal = {
  target: Reference;
  message: string;
  create: boolean;
  model?: string;
  effort?: string;
  schedule?: ScheduleRule;
  attachments?: AttachmentItem[];
};
export type Exchange = {
  id: string;
  at: number;
  harness: HarnessId;
  prompt: string;
  images?: UserImage[];
  imageDelivery?: "sending" | "sent";
  scheduledAttachmentCount?: number;
  followUps?: SteeredPrompt[];
  sessionBoundary?: SessionBoundaryReason;
  answer: string;
  error?: string;
  finished?: boolean;
  refs: Reference[];
  incompleteHistory?: number;
  proposals?: DispatchProposal[];
  scheduledTitles?: string[];
  jobs: Job[];
  summaryOf?: string;
  path?: string;
  topic?: string;
  pending?: 1;
};
type Preferences = {
  path: string;
  roots: string[];
  harness: HarnessId;
  models: Partial<Record<HarnessId, string>>;
  efforts: Partial<Record<HarnessId, string>>;
  threads: Partial<Record<HarnessId, string>>;
  codexToolsVersion?: number;
  bound?: Reference;
  memoryEnabled: boolean;
  lastActivity?: number;
  handoff?: string;
  topic?: string;
  turns?: number;
  injected?: { thread: string; projects: string[] };
  pendingBoundary?: Exclude<SessionBoundaryReason, "new">;
};
const key = "helm.router.v1";
const PENDING_BOUNDARY_REASONS = new Set<string>(["agent", "idle", "context", "memory", "upgrade"]);
function readEfforts(raw: unknown): Preferences["efforts"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const efforts: Preferences["efforts"] = {};
  for (const harness of ["claude", "codex", "antigravity"] as const) {
    const value = (raw as Record<string, unknown>)[harness];
    if (typeof value === "string" && value.trim()) efforts[harness] = value.trim();
  }
  return efforts;
}
function readPreferences(): Preferences {
  const defaults: Preferences = { path: "", roots: [], harness: "claude", models: {}, efforts: {}, threads: {}, memoryEnabled: true };
  try {
    const p = JSON.parse(localStorage.getItem(key) || "null");
    if (p && typeof p.path === "string" && Array.isArray(p.roots) &&
      ["claude", "codex", "antigravity"].includes(p.harness)) {
      const pendingBoundary = typeof p.pendingBoundary === "string" && PENDING_BOUNDARY_REASONS.has(p.pendingBoundary)
        ? (p.pendingBoundary as Preferences["pendingBoundary"])
        : undefined;
      return { ...defaults, ...p, pendingBoundary, efforts: readEfforts(p.efforts), memoryEnabled: p.memoryEnabled !== false };
    }
  } catch { /* No preferences yet. */ }
  return defaults;
}
export const useRouter = create<{
  prefs: Preferences;
  entries: Exchange[];
  expanded: boolean;
  draft: string;
  draftQuotes: RouterQuote[];
  draftAttachments: AttachmentItem[];
  scheduleOnly?: boolean;
  // Only scheduled attachments stay local during the turn.
  turnAttachments?: AttachmentItem[];
  queue: QueuedRouterItem[];
  injected: QueuedRouterItem[];
  queueHold?: "restored" | "uncertain";
  setup: boolean;
  busy?: string;
  chat?: ChatState;
  activity?: string;
  report?: string;
  titlePreview?: { suggestions: TitleSuggestion[]; message?: string };
  issue?: string;
  loaded: boolean;
  hasMore: boolean;
  pageStart?: string;
  topicSince?: number;
}>(() => ({
  prefs: readPreferences(),
  entries: [],
  expanded: false,
  draft: "",
  draftQuotes: [],
  draftAttachments: [],
  queue: [],
  injected: [],
  setup: false,
  loaded: false,
  hasMore: false,
}));

export function addDraftQuote(rawText: string) {
  const text = normalizeQuotedText(rawText);
  if (!text) return;
  useRouter.setState(s => ({
    draftQuotes: [...s.draftQuotes, { id: crypto.randomUUID(), text }],
  }));
}

export function removeDraftQuote(id: string) {
  useRouter.setState(s => ({
    draftQuotes: s.draftQuotes.filter(q => q.id !== id),
  }));
}

function syncRouterQueueEdits() {
  reconcileQueueEdits(owner => {
    if (owner !== ROUTER_QUEUE_ID) return undefined;
    const { queue } = useRouter.getState();
    return { prompts: queue.map(q => q.prompt), ids: queue.map(q => q.id) };
  });
}

export function updateRouterQueueItem(
  index: number,
  text: string,
  attachments: AttachmentItem[],
  expectedId?: string,
) {
  const { queue } = useRouter.getState();
  const targetIndex = resolveQueuedItemIndex(
    queue.length,
    queue.map(q => q.id),
    index,
    expectedId,
  );
  if (targetIndex < 0) return;
  const nextAttachments = normalizeAttachments([], attachments);
  const trimmed = text.trim();
  if (!trimmed && nextAttachments.length === 0) {
    removeRouterQueueItem(targetIndex, expectedId);
    return;
  }
  useRouter.setState(s => {
    const idx = resolveQueuedItemIndex(s.queue.length, s.queue.map(q => q.id), targetIndex, expectedId);
    if (idx < 0) return s;
    const nextQueue = s.queue.slice();
    nextQueue[idx] = {
      ...nextQueue[idx],
      prompt: trimmed,
      attachments: nextAttachments,
      scheduleOnly: nextAttachments.length ? nextQueue[idx].scheduleOnly : undefined,
    };
    return { queue: nextQueue };
  });
  syncRouterQueueEdits();
}

export function removeRouterQueueItem(index: number, expectedId?: string) {
  useRouter.setState(s => {
    const idx = resolveQueuedItemIndex(s.queue.length, s.queue.map(q => q.id), index, expectedId);
    if (idx < 0) return s;
    const nextQueue = [...s.queue.slice(0, idx), ...s.queue.slice(idx + 1)];
    return {
      queue: nextQueue,
      queueHold: nextQueue.length === 0 || idx === 0 ? undefined : s.queueHold,
    };
  });
  syncRouterQueueEdits();
}

export function updateProposalMessage(
  id: string,
  targetId: string,
  message: string,
  persist = true,
) {
  updateRequest(
    id,
    entry => {
      if (!entry.proposals?.some(p => p.target.id === targetId && p.message !== message)) {
        return entry;
      }
      return {
        ...entry,
        proposals: entry.proposals.map(p =>
          p.target.id === targetId ? { ...p, message } : p,
        ),
      };
    },
    persist,
  );
}

export function updateDraftAttachments(change: (items: AttachmentItem[]) => AttachmentItem[]) {
  useRouter.setState(s => {
    const draftAttachments = change(s.draftAttachments);
    return { draftAttachments, scheduleOnly: draftAttachments.length ? s.scheduleOnly : undefined };
  });
}

// Unresolved jobs older than the paged stream stay in `entries` but are not part of the contiguous transcript.
export function pagedEntries(state: { entries: Exchange[]; pageStart?: string }) {
  const start = state.pageStart ? state.entries.findIndex(e => e.id === state.pageStart) : -1;
  return state.entries.slice(Math.max(0, start));
}

export function configure(change: Partial<Preferences>) {
  const prefs = { ...useRouter.getState().prefs, ...change };
  useRouter.setState({ prefs });
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { storageError(); }
}

export function routerPath(path: string, roots: readonly string[] = useRouter.getState().prefs.roots) {
  return !!path && roots.some(root => root === path || path.startsWith(root + "/"));
}

function storageError() {
  useRouter.setState({ issue: msg("Router 本地记录保存失败，请检查存储空间") });
}
const DATABASE = "helm-router", STORE = "requests", FIRST_PAGE = 10;
export const PAGE = 10;
let database: IDBDatabase | undefined;
let cursor: [number, string] | undefined;
let paging: Promise<number> | undefined;

export function unresolved(entry: Exchange) {
  return !entry.finished || entry.jobs.some(j => !j.endedAt && j.status !== "removed");
}
const order = (a: Exchange, b: Exchange) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function save(entry: Exchange) {
  if (!database) return;
  try {
    const tx = database.transaction(STORE, "readwrite");
    tx.onabort = storageError;
    tx.objectStore(STORE).put({ ...entry, pending: unresolved(entry) ? 1 : undefined });
  } catch { storageError(); }
}

// Resolves with true when the scan ran off the end of the source.
function scan(source: IDBObjectStore | IDBIndex, range: IDBKeyRange | undefined, direction: IDBCursorDirection,
  visit: (cursor: IDBCursorWithValue) => boolean | void): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const req = source.openCursor(range, direction);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve(true);
      if (visit(c) === false) return resolve(false);
      c.continue();
    };
  });
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DATABASE, 2);
    req.onupgradeneeded = () => {
      const store = req.result.objectStoreNames.contains(STORE)
        ? req.transaction!.objectStore(STORE) : req.result.createObjectStore(STORE, { keyPath: "id" });
      if (!store.indexNames.contains("at_id")) store.createIndex("at_id", ["at", "id"]);
      if (!store.indexNames.contains("pending")) store.createIndex("pending", "pending");
      store.openCursor().onsuccess = event => {
        const c = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (!c) return;
        const row = c.value as Exchange;
        const pending = unresolved(row) ? 1 : undefined;
        if (row.pending !== pending) c.update({ ...row, pending });
        c.continue();
      };
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

type StoredExchange = Exchange & { proposal?: DispatchProposal };

function readExchange(row: StoredExchange): Exchange {
  if (!row.proposal) return row;
  const { proposal, ...entry } = row;
  return { ...entry, proposals: entry.proposals ?? [proposal] };
}

// A pending confirmation only belongs to the topic it was created in.
function staleProposals(row: Exchange): Exchange {
  const { topic } = useRouter.getState().prefs;
  if (!row.proposals?.length || (topic && row.topic === topic)) return row;
  const next = { ...row, proposals: undefined };
  save(next);
  return next;
}

function settle(row: Exchange, tabs: Record<string, TabState>) {
  if (!row.finished) { row.error = "上次对话已中断"; row.finished = true; row.proposals = undefined; }
  for (const job of row.jobs) {
    if (!job.endedAt && job.status !== "removed") {
      if (job.tabId && tabs[job.tabId]?.task?.routerQueue?.includes(job.operation)) job.status = "queued";
      else { job.status = "stopped"; job.endedAt = Date.now(); }
    }
  }
  return row;
}

export async function loadLedger(tabs: Record<string,TabState>) {
  if (useRouter.getState().loaded) return;
  try {
    if (typeof indexedDB === "undefined") return;
    database = await openDatabase();
    const store = database.transaction(STORE).objectStore(STORE);
    const rows = new Map<string, Exchange>();
    cursor = undefined;
    const exhausted = await scan(store.index("at_id"), undefined, "prev", c => {
      rows.set(c.value.id, readExchange(c.value));
      cursor = c.key as [number, string];
      return rows.size < FIRST_PAGE;
    });
    // Unresolved jobs stay observable even when they are older than the first page.
    const pendingStore = database.transaction(STORE).objectStore(STORE);
    await scan(pendingStore.index("pending"), IDBKeyRange.only(1), "next", c => { rows.set(c.value.id, readExchange(c.value)); });
    const pending = [...rows.values()].filter(unresolved);
    for (const row of pending) { settle(row, tabs); save(row); }
    const more = !exhausted && !!cursor;
    useRouter.setState({ entries: [...rows.values()].map(staleProposals).sort(order), hasMore: more, pageStart: more ? cursor![1] : undefined });
  } catch { storageError(); }
  finally { useRouter.setState({ loaded:true }); }
}

export function loadOlder(count = PAGE): Promise<number> {
  if (paging) return paging;
  const start = cursor;
  if (!database || !start || !useRouter.getState().hasMore) return Promise.resolve(0);
  const run = async () => {
    try {
      const known = new Set(useRouter.getState().entries.map(e => e.id));
      const rows: Exchange[] = [];
      const store = database!.transaction(STORE).objectStore(STORE);
      const exhausted = await scan(store.index("at_id"), IDBKeyRange.upperBound(start, true), "prev", c => {
        cursor = c.key as [number, string];
        if (!known.has(c.value.id)) rows.push(readExchange(c.value));
        return rows.length < count;
      });
      useRouter.setState(s => {
        const ids = new Set(s.entries.map(e => e.id));
        const fresh = rows.filter(r => !ids.has(r.id)).map(staleProposals);
        return { entries: [...fresh, ...s.entries].sort(order), hasMore: !exhausted, pageStart: exhausted ? undefined : cursor![1] };
      });
      return rows.length;
    } catch { storageError(); return 0; }
    finally { paging = undefined; }
  };
  return paging = run();
}

export type HistoryHit = { at: number; role: "user" | "router"; excerpt: string };
export async function searchArchive(query: string, path: string, exclude: string, limit = 8, scanLimit = 3000) {
  const q = query.trim().toLowerCase();
  const { entries, prefs } = useRouter.getState();
  const hits: HistoryHit[] = [];
  const seen = new Set<string>();
  const inspect = (row: Exchange) => {
    if (row.id === exclude || row.summaryOf || seen.has(row.id)) return;
    seen.add(row.id);
    if (row.path ? row.path !== path : prefs.roots.length !== 1) return;
    const excerpt = (raw: string) => {
      const text = safeText(raw).replace(/\[\[session:[^\]]*\]\]/g, "[会话]");
      const i = text.toLowerCase().indexOf(q);
      if (i < 0) return;
      return text.slice(Math.max(0, i - 80), i + q.length + 160).trim();
    };
    const userTexts = [row.prompt, ...(row.followUps?.map(f => f.prompt) ?? [])].filter(Boolean);
    const routerTexts = [...(row.followUps?.map(f => f.beforeAnswer ?? "") ?? []), row.answer].filter(Boolean);
    for (const [role, texts] of [["user", userTexts], ["router", routerTexts]] as const) {
      for (const text of texts) {
        const hit = excerpt(text);
        if (hit && hits.length < limit) hits.push({ at: row.at, role, excerpt: hit });
      }
    }
  };
  if (!database) { [...entries].reverse().forEach(inspect); return hits.slice(0, limit); }
  let scanned = 0;
  const store = database.transaction(STORE).objectStore(STORE);
  await scan(store.index("at_id"), undefined, "prev", c => {
    inspect(c.value);
    return hits.length < limit && ++scanned < scanLimit;
  });
  return hits;
}

export function addRequest(entry: Exchange) {
  const { path, topic } = useRouter.getState().prefs;
  entry = { path, topic, ...entry };
  useRouter.setState(s => ({ entries:[...s.entries,entry], expanded:true, busy:entry.id, report:undefined, issue:undefined }));
  save(entry);
}

export function updateRequest(id:string, change: (entry:Exchange)=>Exchange, persist=true) {
  const entries = useRouter.getState().entries;
  const i = entries.findIndex(e => e.id === id);
  if (i < 0) return;
  const next = change(entries[i]);
  if (next === entries[i]) return;
  useRouter.setState({ entries: entries.map((v,n)=>n===i?next:v) });
  if (persist) save(next);
}

export function updateJob(operation:string | undefined | null, change:Partial<Job>, undoCancellationAt?: number) {
  if (!operation) return;
  const id = operation.split("/")[0];
  updateRequest(id, entry => {
    const i = entry.jobs.findIndex(j => j.operation === operation);
    const old = entry.jobs[i];
    if (!old || old.status === "removed") return entry;
    const retry = (old.status === "error" && ["waiting","queued","running"].includes(change.status ?? "")) ||
      (old.status === "cancelled" && change.status === "queued" && undoCancellationAt !== undefined && old.endedAt === undoCancellationAt);
    if (old.endedAt && !retry) return entry;
    const job = {...old,...(retry ? {result:"",endedAt:undefined,...change} : change)};
    if (Object.keys(change).every(k=> job[k as keyof Job] === old[k as keyof Job])) return entry;
    return { ...entry, jobs: entry.jobs.map((v,n)=>n===i?job:v) };
  });
}

type Matcher = (ref: Reference) => boolean;
function scrub(row: Exchange, matches: Matcher, removed: Set<string>): Exchange | undefined {
  if (row.jobs.some(matches)) removed.add(row.id);
  const proposals = row.proposals?.filter(proposal => !matches(proposal.target));
  if (!removed.has(row.id) && !row.refs.some(matches) && proposals?.length === row.proposals?.length && !(row.summaryOf && removed.has(row.summaryOf))) return;
  return {
    ...row, answer:"", refs:row.refs.filter(r=>!matches(r)), proposals:proposals?.length ? proposals : undefined,
    jobs:row.jobs.map(j=> matches(j) ? {...j, message:"", result:undefined, title:"原会话已移除", status:"removed", endedAt:Date.now()} : j),
  };
}

export function forgetSession(harness:HarnessId, tabId?:string, nativeId?:string | null) {
  const matches = (ref:Reference) => ref.harness === harness && !!((nativeId && ref.nativeId === nativeId) || (tabId && ref.tabId === tabId));
  const {entries,prefs} = useRouter.getState();
  if (prefs.bound && matches(prefs.bound)) configure({bound:undefined});
  const removed = new Set<string>();
  for (const row of entries) {
    const next = scrub(row, matches, removed);
    if (next) updateRequest(row.id, () => next);
  }
  return database ? forgetArchived(matches, removed, new Set(entries.map(e => e.id))) : Promise.resolve();
}

function scrubLoadedSummaries(removed: Set<string>) {
  for (const row of useRouter.getState().entries) {
    if (row.summaryOf && removed.has(row.summaryOf) && row.answer) updateRequest(row.id, e => ({ ...e, answer: "" }));
  }
}

// Rows that were never loaded are rewritten in place by a cursor scan.
async function forgetArchived(matches: Matcher, removed: Set<string>, loaded: Set<string>) {
  try {
    const store = database!.transaction(STORE, "readwrite").objectStore(STORE);
    await scan(store.index("at_id"), undefined, "next", c => {
      const row = readExchange(c.value);
      if (loaded.has(row.id)) return;
      const next = scrub(row, matches, removed);
      if (next) c.update({ ...next, pending: unresolved(next) ? 1 : undefined });
    });
    scrubLoadedSummaries(removed);
  } catch { storageError(); }
}

// The queue carries identifiers next to the text. Two identical prompts can belong to different requests.
export function observeWorker(tab:TabState, previous?:TabState) {
  const task = tab.task;
  const op = task?.routerJob;
  if (!op || !task) return;
  const identity = { tabId:tab.id, nativeId:tab.chat.sessionId };
  if (tab.lastError || task.failedAt) {
    updateJob(op, {...identity,status:"error",result:task.error,endedAt:task.failedAt ?? Date.now()});
  } else if (task.finished && task.completed?.length && task.completed !== previous?.task?.completed) {
    const result = task.completed.at(-1)!;
    const reply=recentSteps(tab.chat,tab.cwd).reply;
    updateJob(op, {...identity,status:"done",result:reply.startsWith(result.summary)?reply:result.summary,turnIndex:result.turnIndex,endedAt:result.at});
  } else if (task.paused || (tab.chat.status==="exited" && previous?.chat.status!=="exited")) {
    updateJob(op, {...identity,status:"stopped",endedAt:Date.now()});
  } else if (previous?.task?.routerJob !== op || previous.chat.pending !== tab.chat.pending || previous.chat.sessionId !== tab.chat.sessionId) {
    updateJob(op, {...identity,status:tab.chat.pending.length?"pending":"running"});
  }
}

// A new Worker has only a tab id until its first native session is initialized.
export function bindNativeSession(tab:TabState) {
  const {prefs,entries}=useRouter.getState();
  const matches=(ref?:Reference)=>!!ref && ref.tabId===tab.id && ref.harness===tab.harness && !ref.nativeId;
  const bind=<T extends Reference>(ref:T):T=>matches(ref)?{...ref,nativeId:tab.chat.sessionId}:ref;
  if(prefs.bound && matches(prefs.bound)) configure({bound:bind(prefs.bound)});
  for(const row of entries) {
    if(row.refs.some(matches)||row.jobs.some(matches)||row.proposals?.some(proposal => matches(proposal.target)))
      updateRequest(row.id,e=>({...e,refs:e.refs.map(bind),jobs:e.jobs.map(bind),
        proposals:e.proposals?.map(proposal => ({...proposal,target:bind(proposal.target)}))}));
  }
}

