import type { TabState } from "../app-store";
import { bridge, type HistoryTarget, type RouterHistory } from "../bridge";
import type { Entry } from "../sidebar-order";
import { nativeSessionId } from "../harness";

export interface SessionSearchHit {
  entry: Entry;
  query: string;
  snippet: string;
  role: "user" | "assistant";
  itemId?: string;
  turnIndex?: number;
  turnId?: string;
  timestamp?: string;
}

export interface SessionSearchProgress {
  query: string;
  hits: SessionSearchHit[];
  searching: boolean;
  unavailable: number;
  limited: boolean;
}

export const MAX_SEARCH_RESULTS = 60;
export const MAX_SEARCH_SESSIONS = 300;
const LOCAL_BATCH = 8;

function sensitiveLine(line: string): boolean {
  const lower = line.toLowerCase();
  if (["-----begin ", "authorization:", "bearer ", "sk-", "ghp_", "github_pat_", "akia", "xoxb-", "eyjhb", "session_token", "access_token", "refresh_token"].some(marker => lower.includes(marker))) return true;
  return ["password", "secret", "api_key", "apikey", "api-key", "token"].some(marker => {
    const index = lower.indexOf(marker);
    return index >= 0 && /^[ :'"]*[:=]/.test(lower.slice(index + marker.length));
  });
}

export function searchSnippet(text: string, query: string): string | null {
  const visible = text.split(/\r?\n/).filter(line => !sensitiveLine(line)).join(" ").replace(/\s+/g, " ").trim();
  if (!visible || visible.startsWith("<system-reminder>")) return null;
  const lower = visible.toLowerCase();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length || !terms.every(term => lower.includes(term))) return null;
  const offset = lower.indexOf(query.toLowerCase());
  const start = Math.max(0, (offset >= 0 ? offset : lower.indexOf(terms[0])) - 65);
  return `${start ? "…" : ""}${visible.slice(start, start + 220)}${visible.length > start + 220 ? "…" : ""}`;
}

export function searchOpenSessions(query: string, entries: readonly Entry[], tabs: Record<string, TabState>, limit = Infinity): SessionSearchHit[] {
  const hits: SessionSearchHit[] = [];
  for (const entry of entries) {
    const items = (entry.tabId ? tabs[entry.tabId]?.chat.items : undefined) ?? [];
    let count = 0;
    for (let i = items.length - 1; i >= 0 && count < 3; i--) {
      const item = items[i];
      if (item.kind !== "user" && item.kind !== "assistant") continue;
      if (item.kind === "user" && item.inlineReply) continue;
      const text = item.kind === "user" ? item.text : item.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n");
      const snippet = searchSnippet(text, query);
      if (!snippet) continue;
      hits.push({ entry, query, snippet, role: item.kind, itemId: item.id,
        turnId: item.uuid, timestamp: item.timestamp === undefined ? undefined : String(item.timestamp) });
      count++;
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

type SearchHistory = (query: string, targets: HistoryTarget[], recent?: boolean, fullText?: boolean, requestId?: string) => Promise<RouterHistory>;

// One shared lane prevents superseded searches from piling up native readers.
let searchLane: Promise<void> = Promise.resolve();
let nextRequest = 0;
export function searchSessionHistory(options: {
  query: string;
  entries: readonly Entry[];
  tabs: Record<string, TabState>;
  signal: AbortSignal;
  onProgress: (progress: SessionSearchProgress) => void;
  readHistory?: SearchHistory;
  cancelHistory?: (requestId: string) => Promise<void>;
}): Promise<void> {
  const { signal, onProgress } = options;
  const query = options.query.trim().replace(/\s+/g, " ");
  if (!query || query.length > 2_048 || signal.aborted) {
    if (!signal.aborted) onProgress({ query, hits: [], searching: false, unavailable: 0, limited: query.length > 2_048 });
    return Promise.resolve();
  }
  const entries = [...options.entries].sort((a, b) => b.time - a.time);
  const hits = searchOpenSessions(query, entries, options.tabs, MAX_SEARCH_RESULTS + 1);
  let limited = hits.length > MAX_SEARCH_RESULTS;
  hits.length = Math.min(hits.length, MAX_SEARCH_RESULTS);
  const unavailable = new Set<string>();
  const publish = (searching: boolean) => {
    if (!signal.aborted) onProgress({ query, hits: [...hits], searching, unavailable: unavailable.size, limited });
  };
  publish(true);
  const read = options.readHistory ?? bridge.routerSearchHistory;
  const cancel = options.cancelHistory ?? bridge.cancelSessionHistorySearch;
  const order = new Map(entries.map((entry, index) => [entry.harness + ":" + entry.key, index]));
  const rank = (entry: Entry) => order.get(entry.harness + ":" + entry.key) ?? Infinity;
  const run = async () => {
    if (signal.aborted) return;
    const targets: { entry: Entry; target: HistoryTarget }[] = [];
    let codexCount = 0;
    for (const entry of entries) {
      if (!entry.sessionId) continue;
      if (entry.harness !== "claude" && entry.harness !== "codex" && entry.harness !== "antigravity") {
        unavailable.add(entry.harness + ":" + entry.key);
        continue;
      }
      if (entry.harness === "codex" && codexCount++ >= MAX_SEARCH_SESSIONS) { limited = true; continue; }
      // Opaque handles avoid native-ID collisions across harnesses.
      targets.push({ entry, target: { sessionId: String(targets.length), harness: entry.harness,
        nativeId: nativeSessionId(entry.harness, entry.sessionId), path: entry.summary?.path || undefined } });
    }
    const local = targets.filter(row => row.entry.harness !== "codex");
    const codex = targets.filter(row => row.entry.harness === "codex");
    const localBatches = Array.from({ length: Math.ceil(local.length / LOCAL_BATCH) }, (_, i) => local.slice(i * LOCAL_BATCH, (i + 1) * LOCAL_BATCH));
    const readBatch = async (batch: typeof targets) => {
      if (signal.aborted) return;
      const requestId = `search-${Date.now().toString(36)}-${(++nextRequest).toString(36)}`;
      const onAbort = () => { void cancel(requestId).catch(() => {}); };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await read(query, batch.map(row => row.target), false, true, requestId);
        if (signal.aborted) return;
        for (const id of result.unavailable) unavailable.add(id);
        for (const hit of result.matches) {
          const entry = batch.find(row => row.target.sessionId === hit.sessionId)?.entry;
          if (!entry || hits.some(previous => previous.entry.harness === entry.harness && previous.entry.key === entry.key && previous.role === hit.role && previous.snippet === hit.snippet)) continue;
          hits.push({ ...hit, entry, query });
        }
        hits.sort((a, b) => rank(a.entry) - rank(b.entry));
        if (hits.length > MAX_SEARCH_RESULTS) { limited = true; hits.length = MAX_SEARCH_RESULTS; }
      } catch {
        if (signal.aborted) return;
        for (const row of batch) unavailable.add(row.target.sessionId);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      publish(true);
    };
    // Local files and the single read-only Codex app-server progress separately.
    // Neither lane can accumulate work from a superseded query.
    await Promise.all([
      (async () => {
        for (const batch of localBatches) {
          if (signal.aborted) return;
          if (hits.length === MAX_SEARCH_RESULTS && rank(batch[0].entry) > rank(hits[hits.length - 1].entry)) {
            limited = true;
            break;
          }
          await readBatch(batch);
        }
      })(),
      codex.length ? readBatch(codex) : Promise.resolve(),
    ]);
    publish(false);
  };
  const task = searchLane.then(run, run);
  searchLane = task.catch(() => {});
  return task;
}
