import type { AppState } from "../app-store";
import type { Block, ChatState, Item } from "./types";

type ToolBlock = Extract<Block, { kind: "tool" }>;
type WorkspaceChats = Pick<AppState, "tabs" | "sideChats">;

export interface WriteOverlap {
  paths: readonly string[];
  peers: readonly { id: string; title: string }[];
}

/** Separate side threads even when their parent process is idle. */
export function writeOverlapSessionId(tabId: string, threadId?: string): string {
  return threadId ? JSON.stringify([tabId, threadId]) : tabId;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Lexical absolute paths preserve repository and worktree boundaries. */
export function resolveWritePath(path: unknown, cwd: string): string | undefined {
  if (typeof path !== "string" || !path || /[\0\r\n]/.test(path) || path.startsWith("~") || /^[a-z][a-z\d+.-]*:/i.test(path)) return;
  if (!path.startsWith("/") && !cwd.startsWith("/")) return;
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.length ? `/${parts.join("/")}` : undefined;
}

function toolWritePaths(tool: ToolBlock): unknown[] {
  if (!["Edit", "Write", "MultiEdit"].includes(tool.name) ||
      !["running", "done"].includes(tool.status) || tool.result?.isError || tool.pluginTool) return [];
  const paths: unknown[] = [tool.input.file_path ?? tool.input.path];
  // ACP edit calls normalize both Codex changes and Antigravity diffs here.
  if (Array.isArray(tool.input.fileChanges)) {
    for (const value of tool.input.fileChanges) {
      const change = record(value);
      if (!change) continue;
      const kind = record(change.kind);
      paths.push(change.path, kind?.move_path, kind?.movePath);
    }
  }
  return paths;
}

const turnPathCache = new WeakMap<Item[], readonly unknown[]>();

function currentTurnWritePaths(items: Item[]): readonly unknown[] {
  const cached = turnPathCache.get(items);
  if (cached) return cached;
  const paths: unknown[] = [];
  let hasPrompt = false;
  // Stop at a real prompt or a settled turn; inline answers still belong to this turn.
  // This never walks older turns, and unchanged histories are shared across renders.
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === "turn_end") break;
    if (item.kind === "user" && !item.inlineReply) {
      hasPrompt = true;
      break;
    }
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) if (block.kind === "tool") paths.push(...toolWritePaths(block));
  }
  const currentPaths = hasPrompt ? paths : [];
  turnPathCache.set(items, currentPaths);
  return currentPaths;
}

export function activeWritePaths(chat: ChatState, live: boolean, fallbackCwd: string): readonly string[] {
  if (!live || chat.status !== "running" || chat.acp?.replay) return [];
  const paths = new Set<string>();
  for (const value of currentTurnWritePaths(chat.items)) {
    const path = resolveWritePath(value, chat.cwd || fallbackCwd);
    if (path) paths.add(path);
  }
  return [...paths];
}

let cachedTabs: WorkspaceChats["tabs"] | undefined;
let cachedSideChats: WorkspaceChats["sideChats"] | undefined;
let cachedOverlaps: ReadonlyMap<string, WriteOverlap> = new Map();

/** Stable selector result until conversations change; no render-time history scans. */
export function selectWriteOverlaps(state: WorkspaceChats): ReadonlyMap<string, WriteOverlap> {
  if (cachedTabs === state.tabs && cachedSideChats === state.sideChats) return cachedOverlaps;
  const sessions: { id: string; title: string; paths: readonly string[] }[] = [];
  for (const tab of Object.values(state.tabs)) {
    sessions.push({ id: tab.id, title: tab.title || tab.projectName, paths: activeWritePaths(tab.chat, tab.live, tab.cwd) });
    for (const thread of state.sideChats[tab.id]?.threads ?? []) {
      sessions.push({ id: writeOverlapSessionId(tab.id, thread.id), title: thread.title, paths: activeWritePaths(thread.chat, thread.live, tab.cwd) });
    }
  }
  const owners = new Map<string, typeof sessions>();
  for (const session of sessions) for (const path of session.paths) {
    const existing = owners.get(path);
    if (existing) existing.push(session);
    else owners.set(path, [session]);
  }
  const overlaps = new Map<string, WriteOverlap>();
  for (const session of sessions) {
    const paths: string[] = [];
    const peers = new Map<string, { id: string; title: string }>();
    for (const path of session.paths) {
      const shared = owners.get(path) ?? [];
      if (shared.length < 2) continue;
      paths.push(path);
      for (const peer of shared) if (peer.id !== session.id) peers.set(peer.id, { id: peer.id, title: peer.title });
    }
    if (paths.length) overlaps.set(session.id, { paths: paths.sort(), peers: [...peers.values()] });
  }
  cachedTabs = state.tabs;
  cachedSideChats = state.sideChats;
  cachedOverlaps = overlaps;
  return overlaps;
}
