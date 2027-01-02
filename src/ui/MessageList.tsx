import { MessageWindow, rowAt, WINDOW_THRESHOLD } from "./MessageWindow";
import { locateMessage } from "../search/message-target";
import { memo, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  getRestoredChatScroll,
  seedRestoredChatScroll,
  notifyWorkspaceChatScrollChanged,
  registerChatScrollSnapshot,
  useApp,
  type TabState,
  type ChatScrollSnapshot,
} from "../app-store";
import {
  attachmentDisplayLabel,
  normalizeQuotedText,
  segmentsToPlainText,
} from "../chat/composer-model";
import { hasCapability } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { acpForkItemId, groupChatItems, processParts, type AssistantTurnGroup, type ProcessPart, type ProcessStep } from "../chat/turn-groups";
import { type SubagentRecord } from "../chat/subagents";
import { navigationTurns } from "../chat/turn-navigation";
import type { Block, Item } from "../chat/types";
import { retryLabel, type RequestRetry } from "../chat/retry";
import { formatSeconds, formatTokens } from "../format";
import {
  IconArrowDown,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFork,
  IconQuote,
  IconSideChat,
  IconTerminal,
  IconUndo,
  IconX,
} from "./Icons";
import { isImeComposing, useImeGuard } from "./ime";
import { clearHighlight, paintHighlight } from "./file-navigation";
import { matchShortcut } from "./shortcuts";
import { copyFilePath, markdownFilePathAt } from "./AppContextMenu";
import { TaskNotice } from "./BackgroundTasks";
import {
  Markdown,
  MarkdownImageGalleryProvider,
  MarkdownNavigationProvider,
  writeClipboardText,
} from "./Markdown";
import {
  computeChatTailSignature,
  distanceFromBottom,
  hasScrollableAncestorWithUpwardRoom,
  PIN_REATTACH_THRESHOLD_PX,
  resolveScrollFollowOnScroll,
} from "./message-list-scroll";
import { MediaLightbox, UserImageLightbox, type MediaPreviewItem } from "./MediaPreview";
export { UserImageLightbox };
import {
  coalesceTimelineParts,
  groupCollapsedSubagentIds,
  SubagentActivityCard,
  SubagentParallelCluster,
} from "./SubagentActivityCard";
import { ThinkingContent, TranslationVisible } from "./ThinkingContent";
import { ToolRow } from "./ToolRow";
import { TurnPlanCard } from "./TurnPlanCard";
import { TurnNavigation } from "./TurnNavigation";
import { UserBubbleContent } from "./UserBubbleContent";
import { UserMessageAttachments } from "./UserMessageAttachments";
import {
  clampPopoverPosition,
  computeSelectionToolbarPosition,
  type SelectionMenuAnchor,
} from "./quote-menu-position";
import { ChatChangesCard } from "./ChatChangesCard";
import {
  resolveSessionKey,
  useReviewStore,
  type TurnRecord,
} from "../review/store";
import {
  isReadOnlyAssistantTurn,
  resolveTurnChanges,
} from "../review/session-changes";
import { useNow } from "./use-now";
import { WelcomeGreeting } from "./WelcomeGreeting";
import {
  computeScrollAnchorAdjustment,
  findScrollAnchorIndex,
  getProcessScrollState,
  PROCESS_BOTTOM_THRESHOLD_PX,
  resolveProcessInitialScroll,
  saveProcessScrollState,
  type ScrollAnchor,
} from "./process-details-state";

const BOTTOM_THRESHOLD_PX = 80;
const PROCESS_SCROLL_DEBOUNCE_MS = 100;
const INACTIVE_TRANSLATION_SCHEDULE = { active: false, priority: 0 };
const MAX_CHAT_FIND_RANGES = 500;
const IS_MAC_FIND = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);

export type FindPaneTarget = "files" | "side_chat" | "main_chat" | "none";

let lastPointerFindScope: Exclude<FindPaneTarget, "none"> | null = null;
let currentFindHighlightOwner: symbol | null = null;

export function setLastPointerFindScope(scope: Exclude<FindPaneTarget, "none"> | null) {
  lastPointerFindScope = scope;
}

export function getLastPointerFindScope(): Exclude<FindPaneTarget, "none"> | null {
  return lastPointerFindScope;
}

export function paintOwnedFindHighlights(owner: symbol, passive: Range[], active: Range[]) {
  currentFindHighlightOwner = owner;
  paintHighlight("helm-find", passive);
  paintHighlight("helm-find-active", active);
}

export function clearOwnedFindHighlights(owner: symbol) {
  if (currentFindHighlightOwner !== owner) return;
  currentFindHighlightOwner = null;
  clearHighlight("helm-find");
  clearHighlight("helm-find-active");
}

function findScopeOfNode(node: Node | Element | null | undefined): Exclude<FindPaneTarget, "none"> | null {
  if (!node) return null;
  const el =
    typeof (node as Element).closest === "function"
      ? (node as Element)
      : (node as Node).parentElement;
  const scope = el?.closest?.("[data-find-scope]")?.getAttribute("data-find-scope");
  return scope === "files" || scope === "side_chat" || scope === "main_chat" ? scope : null;
}

export function resolveFindTarget(params: {
  activeElement?: Element | null;
  selectionNode?: Node | null;
  lastPointerScope?: Exclude<FindPaneTarget, "none"> | null;
  settingsOpen: boolean;
  tasksOpen: boolean;
  hasModal: boolean;
  hasActiveTab: boolean;
  filesVisible?: boolean;
  sideChatVisible?: boolean;
  filesFullscreen?: boolean;
  sideChatFullscreen?: boolean;
}): FindPaneTarget {
  if (params.settingsOpen || params.tasksOpen || params.hasModal || !params.hasActiveTab) {
    return "none";
  }
  const isAllowed = (scope: Exclude<FindPaneTarget, "none">): boolean => {
    if (scope === "files") return Boolean(params.filesFullscreen || params.filesVisible !== false);
    if (scope === "side_chat") return Boolean(params.sideChatFullscreen || params.sideChatVisible !== false);
    return !params.filesFullscreen && !params.sideChatFullscreen;
  };
  if (params.lastPointerScope && isAllowed(params.lastPointerScope)) {
    return params.lastPointerScope;
  }
  const activeScope = findScopeOfNode(params.activeElement);
  if (activeScope && isAllowed(activeScope)) return activeScope;
  const selectionScope = findScopeOfNode(params.selectionNode);
  if (selectionScope && isAllowed(selectionScope)) return selectionScope;
  if (params.filesFullscreen) return "files";
  if (params.sideChatFullscreen) return "side_chat";
  return "main_chat";
}

export function findTextMatchOffsets(
  text: string,
  query: string,
  caseSensitive = false,
): Array<{ start: number; end: number }> {
  if (!text || !query) return [];
  // Unicode case conversion may change the number of UTF-16 code units.
  // Use offsets in the original string for DOM Range boundaries.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, caseSensitive ? "g" : "giu");
  const out: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(pattern)) {
    out.push({ start: match.index, end: match.index + match[0].length });
  }
  return out;
}

export function stepFindIndex(current: number, count: number, delta: -1 | 1): number {
  if (count <= 0) return 0;
  return (current + delta + count) % count;
}

export function collectDomTextMatches(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
): Range[] {
  if (!query || typeof document === "undefined" || typeof document.createTreeWalker !== "function") {
    return [];
  }
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("[data-chat-find-bar], [data-find-ignore], script, style, textarea, input")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let currentNode = walker.nextNode();
  while (currentNode) {
    // A file label keeps the extension outside the ellipsis but is searchable as one name.
    const parent = currentNode.parentElement;
    const suffix = parent?.hasAttribute("data-file-stem")
      ? parent.nextElementSibling?.firstChild
      : null;
    const text = currentNode.nodeValue ?? "";
    const hits = findTextMatchOffsets(text + (suffix?.nodeValue ?? ""), query, caseSensitive);
    for (const hit of hits) {
      const range = document.createRange();
      if (suffix && hit.start >= text.length) range.setStart(suffix, hit.start - text.length);
      else range.setStart(currentNode, hit.start);
      if (suffix && hit.end > text.length) range.setEnd(suffix, hit.end - text.length);
      else range.setEnd(currentNode, hit.end);
      ranges.push(range);
    }
    currentNode = walker.nextNode();
    if (suffix && currentNode === suffix) currentNode = walker.nextNode();
  }
  return ranges;
}

export function activeRightPaneFlags(tabId: string | undefined): {
  filesVisible: boolean;
  sideChatVisible: boolean;
  filesFullscreen: boolean;
  sideChatFullscreen: boolean;
} {
  if (!tabId) {
    return {
      filesVisible: false,
      sideChatVisible: false,
      filesFullscreen: false,
      sideChatFullscreen: false,
    };
  }
  const state = useApp.getState();
  const rp = state.rightPanels[tabId];
  if (!rp || !rp.open) {
    return {
      filesVisible: false,
      sideChatVisible: false,
      filesFullscreen: false,
      sideChatFullscreen: false,
    };
  }
  const activeRt = rp.tabs.find((t) => t.id === rp.activeId);
  const full = Boolean(rp.fullscreen && !rp.fullscreenMainActive);
  return {
    filesVisible: !rp.fullscreenMainActive && activeRt?.kind === "files",
    sideChatVisible: !rp.fullscreenMainActive && activeRt?.kind === "side_chat",
    filesFullscreen: full && activeRt?.kind === "files",
    sideChatFullscreen: full && activeRt?.kind === "side_chat",
  };
}

export function useChatFind(params: {
  scope: "main_chat" | "side_chat";
  scopeKey: string;
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onBeforeJump?: () => void;
}) {
  const { scope, scopeKey, active, containerRef, scrollContainerRef, onBeforeJump } = params;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [index, setIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  const [domRevision, setDomRevision] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const highlightOwnerRef = useRef<symbol>(Symbol(`chat-find:${scope}`));
  const lastScrolledRef = useRef<{ query: string; caseSensitive: boolean; index: number } | null>(null);

  const clearMine = useCallback(() => {
    clearOwnedFindHighlights(highlightOwnerRef.current);
  }, []);

  useEffect(() => {
    setOpen(false);
    setQuery("");
    setIndex(0);
    setMatchCount(0);
    lastScrolledRef.current = null;
    clearMine();
  }, [scopeKey, clearMine]);

  useEffect(() => clearMine, [clearMine]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const state = useApp.getState();
      if (matchShortcut(event, IS_MAC_FIND, state.settings.shortcuts)?.id !== "file-find") return;
      const hasModal = Boolean(document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'));
      const flags = activeRightPaneFlags(state.activeTabId ?? undefined);
      const target = resolveFindTarget({
        activeElement: document.activeElement,
        selectionNode: typeof window !== "undefined" ? window.getSelection()?.anchorNode : null,
        lastPointerScope: lastPointerFindScope,
        settingsOpen: state.settingsOpen,
        tasksOpen: state.tasksOpen,
        hasModal,
        hasActiveTab: Boolean(state.activeTabId),
        ...flags,
      });
      if (target !== scope) return;
      event.preventDefault();
      if (!open && document.activeElement instanceof HTMLElement && !inputRef.current?.contains(document.activeElement)) {
        previousFocusRef.current = document.activeElement;
      }
      setOpen(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, open, scope]);

  useEffect(() => {
    if (!open || !active) return;
    const container = containerRef.current;
    if (!container || typeof MutationObserver === "undefined") return;
    let raf = 0;
    const observer = new MutationObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setDomRevision((r) => r + 1);
      });
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [active, containerRef, open]);

  useEffect(() => {
    if (!active || !open || !deferredQuery) {
      setMatchCount(0);
      lastScrolledRef.current = null;
      clearMine();
      return;
    }
    const container = containerRef.current;
    if (!container) {
      setMatchCount(0);
      clearMine();
      return;
    }
    const ranges = collectDomTextMatches(container, deferredQuery, caseSensitive);
    const total = ranges.length;
    setMatchCount(total);
    if (total === 0) {
      lastScrolledRef.current = null;
      clearMine();
      return;
    }
    const safeIndex = Math.min(index, total - 1);
    if (safeIndex !== index) {
      setIndex(safeIndex);
      return;
    }
    const from = Math.max(0, Math.min(safeIndex - Math.floor(MAX_CHAT_FIND_RANGES / 2), total - MAX_CHAT_FIND_RANGES));
    const to = Math.min(total, from + MAX_CHAT_FIND_RANGES);
    const passive: Range[] = [];
    for (let i = from; i < to; i += 1) {
      if (i !== safeIndex) passive.push(ranges[i]);
    }
    paintOwnedFindHighlights(highlightOwnerRef.current, passive, [ranges[safeIndex]]);

    const prev = lastScrolledRef.current;
    if (!prev || prev.query !== deferredQuery || prev.caseSensitive !== caseSensitive || prev.index !== safeIndex) {
      lastScrolledRef.current = { query: deferredQuery, caseSensitive, index: safeIndex };
      onBeforeJump?.();
      const range = ranges[safeIndex];
      const scrollEl = scrollContainerRef?.current;
      const rect = range.getBoundingClientRect();
      if (scrollEl && rect.height > 0) {
        const box = scrollEl.getBoundingClientRect();
        const padding = 40;
        if (rect.top < box.top + padding) {
          scrollEl.scrollTop -= box.top + padding - rect.top;
        } else if (rect.bottom > box.bottom - padding) {
          scrollEl.scrollTop += rect.bottom - (box.bottom - padding);
        }
      } else {
        range.startContainer.parentElement?.scrollIntoView?.({ block: "center", inline: "nearest" });
      }
    }
  }, [active, caseSensitive, clearMine, containerRef, deferredQuery, domRevision, index, onBeforeJump, open, scrollContainerRef]);

  const close = useCallback(() => {
    setOpen(false);
    lastScrolledRef.current = null;
    clearMine();
    const restore = previousFocusRef.current;
    previousFocusRef.current = null;
    if (restore && restore.isConnected) {
      requestAnimationFrame(() => restore.focus({ preventScroll: true }));
    }
  }, [clearMine]);

  const step = useCallback(
    (delta: -1 | 1) => {
      if (matchCount <= 0) return;
      lastScrolledRef.current = null;
      setIndex((curr) => stepFindIndex(Math.min(curr, matchCount - 1), matchCount, delta));
    },
    [matchCount],
  );

  const activeIndex = matchCount === 0 ? 0 : Math.min(index, matchCount - 1);

  return {
    open,
    query,
    caseSensitive,
    activeIndex,
    matchCount,
    inputRef,
    setQuery: (next: string) => {
      setQuery(next);
      setIndex(0);
      lastScrolledRef.current = null;
    },
    toggleCaseSensitive: () => {
      setCaseSensitive((prev) => !prev);
      setIndex(0);
      lastScrolledRef.current = null;
    },
    step,
    close,
  };
}

export function ChatFindBar({
  query,
  caseSensitive,
  activeIndex,
  matchCount,
  inputRef,
  onQueryChange,
  onToggleCaseSensitive,
  onStep,
  onClose,
  className = "",
}: {
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matchCount: number;
  inputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onStep: (delta: -1 | 1) => void;
  onClose: () => void;
  className?: string;
}) {
  const ime = useImeGuard();
  const countLabel = query === "" ? "" : matchCount === 0 ? "0 / 0" : `${activeIndex + 1} / ${matchCount}`;
  return (
    <div
      role="search"
      data-chat-find-bar="true"
      className={`popover-panel flex h-9 max-w-[calc(100%-2rem)] items-center gap-1 px-2 ${className}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !ime.isImeEvent(event)) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <input
        autoCorrect="off"
        autoCapitalize="off"
        ref={inputRef}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || ime.isImeEvent(event)) return;
          event.preventDefault();
          onStep(event.shiftKey ? -1 : 1);
        }}
        placeholder={msg("在对话中查找")}
        aria-label={msg("在对话中查找")}
        spellCheck={false}
        autoComplete="off"
        className="h-6 w-44 min-w-0 bg-transparent px-1 text-ui-sm text-ink outline-none placeholder:text-muted"
      />
      <span className="min-w-[44px] text-center font-mono text-code-sm text-muted">
        {countLabel}
      </span>
      <button
        type="button"
        onClick={onToggleCaseSensitive}
        aria-pressed={caseSensitive}
        title={msg("区分大小写")}
        aria-label={msg("区分大小写")}
        className={`flex h-6 w-6 items-center justify-center rounded-md font-mono text-[11px] font-medium transition-colors ${
          caseSensitive ? "bg-active text-ink" : "text-muted hover:bg-hover hover:text-ink"
        }`}
      >
        Aa
      </button>
      <button
        type="button"
        onClick={() => onStep(-1)}
        disabled={matchCount === 0}
        title={msg("上一个 (Shift+Enter)")}
        aria-label={msg("上一个匹配")}
        className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <IconChevronDown size={13} className="rotate-180" />
      </button>
      <button
        type="button"
        onClick={() => onStep(1)}
        disabled={matchCount === 0}
        title={msg("下一个 (Enter)")}
        aria-label={msg("下一个匹配")}
        className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <IconChevronDown size={13} />
      </button>
      <button
        type="button"
        onClick={onClose}
        title={msg("关闭 (Esc)")}
        aria-label={msg("关闭查找")}
        className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        <IconX size={12} />
      </button>
    </div>
  );
}

let visibilityBatchPriority = 0;
let visibilityBatchActive = false;

function nextVisibilityPriority(): number {
  if (!visibilityBatchActive) {
    visibilityBatchActive = true;
    visibilityBatchPriority = Math.max(Date.now(), visibilityBatchPriority + 1);
    setTimeout(() => {
      visibilityBatchActive = false;
    }, 0);
  }
  return visibilityBatchPriority;
}
const EMPTY_REVIEW_TURNS: TurnRecord[] = [];
const EMPTY_PROCESS_STEPS: readonly ProcessStep[] = [];

// Absolute offsets alone become stale when unmounted rows use estimated heights.
function chatSnapshot(el: HTMLElement, atBottom: boolean): ChatScrollSnapshot {
  const snapshot: ChatScrollSnapshot = { scrollTop: el.scrollTop, atBottom };
  const rows = !atBottom && el.querySelector("[data-message-rows]")?.children;
  if (rows && rows.length > WINDOW_THRESHOLD) {
    const top = el.getBoundingClientRect().top;
    const index = rowAt(rows, top + 8);
    snapshot.chatAnchor = { index, offset: rows[index].getBoundingClientRect().top - top };
  }
  return snapshot;
}

function restoredTop(el: HTMLElement, saved: ChatScrollSnapshot | undefined, fallback: number) {
  const anchor = saved?.chatAnchor;
  const row = anchor && el.querySelector("[data-message-rows]")?.children[anchor.index];
  return row ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset : fallback;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function formatClockTime(ts?: number): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatAssistantTimestamp(ts?: number): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const clock = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return clock;
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${month}-${day} ${clock}`;
}

export function CopyButton({ text, title }: { text: string; title?: string }) {
  useUiLanguage();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resolvedTitle = title ?? msg("复制");

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await writeClipboardText(text);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1400);
    } else {
      useApp.getState().showToast(msg("复制失败"), "error");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={copied ? msg("已复制") : resolvedTitle}
      aria-label={resolvedTitle}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
    >
      {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
      {copied && <span className="text-ok">{msg("已复制")}</span>}
    </button>
  );
}

interface TurnActivity {
  label: string;
  tone: "active" | "waiting";
  retry?: RequestRetry;
}

function toolActivityLabel(name: string, pluginTool?: boolean): string {
  if (name === "Read") return msg("正在读取文件");
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") {
    return msg("正在编辑文件");
  }
  if (name === "Grep" || name === "Glob") return msg("正在搜索代码");
  if (name === "Bash") return msg("正在执行命令");
  if (!pluginTool && (name === "Agent" || name === "Task" || name === "invoke_subagent" || name === "task")) return msg("正在运行子智能体");
  if (name === "WebFetch" || name === "WebSearch") return msg("正在检索网络");
  return msg("正在调用工具 · {name}", { name });
}

function resolveTurnActivity(tab: TabState, turnItems: Item[]): TurnActivity | null {
  const { status, init, pending, sessionId } = tab.chat;
  if (status !== "starting" && status !== "running") {
    if (tab.injectedPrompts.length > 0) {
      return { label: msg("正在思考"), tone: "active" };
    }
    return null;
  }

  const assistantItems = turnItems.filter(
    (it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant",
  );

  if (pending[0]?.question) return { label: msg("等待你的回答"), tone: "waiting" };
  if (!pending.length && tab.chat.retry) {
    return { label: retryLabel(tab.chat.retry), tone: "waiting", retry: tab.chat.retry };
  }
  if (!pending.length && tab.sending && assistantItems.length === 0) {
    return tab.sending === "reconnecting"
      ? { label: msg("正在重新连接会话并重试发送"), tone: "waiting" }
      : { label: msg("正在准备发送"), tone: "active" };
  }
  if (status === "starting" || (!init && !tab.chat.acp && assistantItems.length === 0)) {
    return {
      label: sessionId ? msg("正在恢复会话") : msg("正在创建聊天"),
      tone: "active",
    };
  }

  if (pending.length > 0) {
    const req = pending[0];
    if (req.toolName === "AskUserQuestion") {
      return { label: msg("等待你的回答"), tone: "waiting" };
    }
    if (req.toolName === "ExitPlanMode") {
      return { label: msg("等待批准计划"), tone: "waiting" };
    }
    return { label: msg("等待确认 · {toolName}", { toolName: req.toolName }), tone: "waiting" };
  }

  const allBlocks: Block[] = [];
  for (const assistant of assistantItems) {
    for (const block of assistant.blocks) {
      if (block.kind !== "other") {
        allBlocks.push(block);
      }
    }
  }

  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    const block = allBlocks[i];
    if (block.kind === "subagent") {
      const sub = tab.chat.subagents?.[block.subagentId];
      const active =
        sub !== undefined
          ? sub.status === "running"
          : block.action === "started" || block.action === "interacted";
      if (active) {
        return { label: msg("正在运行子智能体"), tone: "active" };
      }
    }
    if (block.kind === "tool" && (block.status === "streaming" || block.status === "running")) {
      return { label: toolActivityLabel(block.name, block.pluginTool), tone: "active" };
    }
  }

  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    const block = allBlocks[i];
    if (block.kind === "thinking" && !block.done) {
      return { label: msg("正在思考"), tone: "active" };
    }
  }

  const latest = allBlocks[allBlocks.length - 1];
  if (latest && latest.kind === "text" && latest.text.length > 0) {
    return { label: msg("正在回复"), tone: "active" };
  }

  if (Object.values(tab.chat.subagents ?? {}).some((s) => s.status === "running")) {
    return { label: msg("正在运行子智能体"), tone: "active" };
  }

  const hasAnyTool = allBlocks.some((block) => block.kind === "tool");
  return {
    label: hasAnyTool ? msg("正在工作") : msg("正在思考"),
    tone: "active",
  };
}

function formatTurnElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const hours = Math.floor(sec / 3600);
  const min = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hours > 0) return `${hours}h ${min}m ${rem}s`;
  return `${min}m ${rem}s`;
}

function TurnActivityHeader({
  activity,
  startedAt,
}: {
  activity: TurnActivity;
  startedAt: number;
}) {
  const now = useNow(1000);
  const elapsed = formatTurnElapsed(now - startedAt);
  const isWaiting = activity.tone === "waiting";

  return (
    <div
      aria-live="polite"
      className="flex items-center gap-1.5 font-mono text-ui-sm leading-none tracking-[0.01em]"
    >
      <span
        aria-hidden="true"
        className={`turn-glyph text-ui-xs ${isWaiting ? "text-warn" : "text-muted"}`}
      >
        ✦
      </span>
      <span className={isWaiting ? "font-medium text-warn" : "status-shimmer font-medium"}>
        {activity.retry ? retryLabel(activity.retry, Date.now()) : activity.label}
      </span>
      <span className="text-subtle">· {elapsed}</span>
    </div>
  );
}

function TurnActivityInline({
  activity,
  startedAt,
}: {
  activity: TurnActivity;
  startedAt: number;
}) {
  const now = useNow(1000);
  const elapsed = formatTurnElapsed(now - startedAt);
  const isWaiting = activity.tone === "waiting";

  return (
    <span aria-live="polite" className="inline-flex items-center gap-1.5 font-mono text-ui-sm leading-none tracking-[0.01em]">
      <span
        aria-hidden="true"
        className={`turn-glyph text-ui-xs ${isWaiting ? "text-warn" : "text-muted"}`}
      >
        ✦
      </span>
      <span className={isWaiting ? "font-medium text-warn" : "status-shimmer font-medium"}>
        {activity.retry ? retryLabel(activity.retry, Date.now()) : activity.label}
      </span>
      <span className="text-subtle">· {elapsed}</span>
    </span>
  );
}

function closestChatItemElement(node: Node | null): HTMLElement | null {
  if (!node) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  return el?.closest<HTMLElement>("[data-chat-item-id]") ?? null;
}

export function MessageList({ tab, visible = true }: { tab: TabState; visible?: boolean }) {
  const lang = useUiLanguage();
  const items = tab.chat.items;
  const preview = tab.chat.status === "starting" && !items.length ? tab.chat.acp?.replay?.preview : undefined;
  const isEmpty = items.length === 0 && !tab.startingPrompt && tab.chat.status !== "starting";
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const windowRef = useRef<MessageWindow>(null);
  const quoteMenuRef = useRef<HTMLDivElement>(null);
  const selectingInMessagesRef = useRef(false);
  const selectionRafRef = useRef<number | null>(null);
  const allowSideChat = hasCapability(tab.harness, "chat.side");
  const [quoteMenu, setQuoteMenu] = useState<{
    mode: "selection" | "context";
    left: number;
    top: number;
    text: string;
    anchor?: SelectionMenuAnchor;
    filePath?: string;
  } | null>(null);
  const initialRestoredScroll = getRestoredChatScroll(tab.id);
  const initialPinned = initialRestoredScroll?.atBottom ?? true;
  const [atBottom, setAtBottom] = useState<boolean>(initialPinned);
  const [showJumpButton, setShowJumpButton] = useState<boolean>(!initialPinned);
  const [hasUnread, setHasUnread] = useState<boolean>(false);
  const pinnedRef = useRef<boolean>(initialPinned);
  const jumpingToBottomRef = useRef<boolean>(false);
  const jumpTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollTopRef = useRef<number>(initialRestoredScroll?.scrollTop ?? 0);
  const pendingRestoreScrollTopRef = useRef<number | null>(
    initialRestoredScroll && !initialRestoredScroll.atBottom
      ? initialRestoredScroll.scrollTop
      : null,
  );
  const prevTailSigRef = useRef<{ tabId: string; sig: string }>({ tabId: tab.id, sig: "" });
  const programmaticScrollUntilRef = useRef<number>(0);
  const clearJumpTimeout = useCallback(() => {
    if (jumpTimeoutRef.current !== null) {
      clearTimeout(jumpTimeoutRef.current);
      jumpTimeoutRef.current = null;
    }
  }, []);
  useEffect(() => clearJumpTimeout, [clearJumpTimeout]);
  const [highlightedAnchor, setHighlightedAnchor] = useState<{
    itemId: string | null;
    turnIndex: number | null;
    entryIndex?: number;
    key: number;
  } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabRunning =
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.injectedPrompts.length > 0;

  const chatScrollRequest = useApp((state) =>
    state.chatScrollRequest?.tabId === tab.id ? state.chatScrollRequest : null,
  );

  const [fallbackTurnStart, setFallbackTurnStart] = useState<number>(() => Date.now());
  const coldStartAtRef = useRef<{ tabId: string; ts: number; targetUserCount: number } | null>(null);
  const prevRunStateRef = useRef<{ tabId: string; running: boolean; anchorUserTs: number | null }>({
    tabId: tab.id,
    running: false,
    anchorUserTs: null,
  });

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const userCount = useMemo(
    () => items.reduce((count, item) => (item.kind === "user" && !item.inlineReply ? count + 1 : count), 0),
    [items],
  );

  const anchorUserTs = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind === "user" && !item.inlineReply && typeof item.timestamp === "number") {
        return item.timestamp;
      }
    }
    return null;
  }, [items]);

  useEffect(() => {
    const prev = prevRunStateRef.current;
    const enteredRun = tabRunning && (prev.tabId !== tab.id || !prev.running);
    const advancedTurn = tabRunning && prev.tabId === tab.id && prev.anchorUserTs !== anchorUserTs;

    if (enteredRun || advancedTurn) {
      const now = Date.now();
      setFallbackTurnStart(now);
      if (tab.startingPrompt) {
        coldStartAtRef.current = { tabId: tab.id, ts: now, targetUserCount: userCount + 1 };
      } else if (
        !coldStartAtRef.current ||
        coldStartAtRef.current.tabId !== tab.id ||
        userCount !== coldStartAtRef.current.targetUserCount
      ) {
        coldStartAtRef.current = null;
      }
    } else if (!tabRunning) {
      coldStartAtRef.current = null;
    } else if (
      !tab.startingPrompt &&
      coldStartAtRef.current &&
      (coldStartAtRef.current.tabId !== tab.id || userCount !== coldStartAtRef.current.targetUserCount)
    ) {
      coldStartAtRef.current = null;
    }

    prevRunStateRef.current = { tabId: tab.id, running: tabRunning, anchorUserTs };
  }, [tabRunning, tab.id, tab.startingPrompt, anchorUserTs, userCount]);

  const displayEntries = useMemo(
    () => groupChatItems(items, tabRunning),
    [items, tabRunning],
  );

  const search = chatScrollRequest?.search;
  const searchTarget = useMemo(() => search && locateMessage(displayEntries, search, tab.chat.truncatedHistory),
    [displayEntries, search, tab.chat.truncatedHistory]);
  const searchOwner = useRef(Symbol("session-search"));
  useEffect(() => {
    const owner = searchOwner.current;
    return () => clearOwnedFindHighlights(owner);
  }, [tab.id, visible]);

  const turns = useMemo(() => navigationTurns(displayEntries), [displayEntries, lang]);

  const sessionKey = resolveSessionKey(tab);
  const entriesWithMeta = useMemo(() => {
    let currentTurnIndex = -1;
    let currentUser: { id: string; text: string } | null = null;
    const turnStats = new Map<
      number,
      { isReadOnly: boolean; isLive: boolean; lastGroupId: string }
    >();
    const tagged = displayEntries.map((entry) => {
      if (entry.kind === "notice" || (entry.kind === "user" && entry.item.inlineReply)) {
        return { entry, turnIndex: null as number | null, turnUser: null as { id: string; text: string } | null };
      }
      if (entry.kind === "user") {
        currentTurnIndex += 1;
        currentUser = { id: entry.item.id, text: entry.item.text };
      } else if (entry.kind === "assistant_turn" && currentTurnIndex >= 0) {
        const prev = turnStats.get(currentTurnIndex);
        const segmentReadOnly = isReadOnlyAssistantTurn(entry.assistants);
        turnStats.set(currentTurnIndex, {
          isReadOnly: (prev?.isReadOnly ?? true) && segmentReadOnly,
          isLive: (prev?.isLive ?? false) || entry.isLive,
          lastGroupId: entry.id,
        });
      }
      return {
        entry,
        turnIndex: currentTurnIndex >= 0 ? currentTurnIndex : null,
        turnUser: currentTurnIndex >= 0 ? currentUser : null,
      };
    });

    return tagged.map((item) => {
      if (item.entry.kind !== "assistant_turn") {
        return {
          ...item,
          isTurnReadOnly: true,
          turnIsLive: false,
          isLastGroupOfTurn: true,
        };
      }
      const stats = item.turnIndex !== null ? turnStats.get(item.turnIndex) : undefined;
      return {
        ...item,
        isTurnReadOnly: stats ? stats.isReadOnly : isReadOnlyAssistantTurn(item.entry.assistants),
        turnIsLive: stats ? stats.isLive : item.entry.isLive,
        isLastGroupOfTurn: stats ? stats.lastGroupId === item.entry.id : true,
      };
    });
  }, [displayEntries]);

  const lastCompletedTurnId = useMemo(() => {
    if (tabRunning || displayEntries.length === 0) return null;
    let index = displayEntries.length - 1;
    while (index >= 0) {
      const entry = displayEntries[index];
      if (entry.kind !== "notice" || !entry.item.taskNotification) break;
      index -= 1;
    }
    const last = displayEntries[index];
    if (
      last?.kind === "assistant_turn" &&
      !last.isLive &&
      ((last.lastAssistant !== null && (!last.isInterrupted || hasSubstantiveOutput(last))) ||
        (!last.isInterrupted && last.turnEnd?.isError))
    ) {
      return last.id;
    }
    return null;
  }, [displayEntries, tabRunning]);

  const lastEntry = displayEntries.length > 0 ? displayEntries[displayEntries.length - 1] : null;
  const lastForkTurn = [...displayEntries].reverse().find((entry) => entry.kind === "assistant_turn" && !entry.isLive);
  const lastForkTurnId = lastForkTurn?.kind === "assistant_turn" ? lastForkTurn.id : undefined;
  const hasLiveAssistantTurn = Boolean(
    lastEntry && lastEntry.kind === "assistant_turn" && lastEntry.isLive && !tab.startingPrompt,
  );

  const activeTurnItems = useMemo(() => {
    if (!tabRunning || tab.startingPrompt) return [];
    if (lastEntry && lastEntry.kind === "assistant_turn" && lastEntry.isLive) {
      return lastEntry.assistants;
    }
    return [];
  }, [tabRunning, tab.startingPrompt, lastEntry]);

  const turnActivity = resolveTurnActivity(tab, activeTurnItems);

  const coldStartTs =
    coldStartAtRef.current &&
    coldStartAtRef.current.tabId === tab.id &&
    (tab.startingPrompt !== null || userCount === coldStartAtRef.current.targetUserCount)
      ? coldStartAtRef.current.ts
      : null;
  const turnStartedAt =
    tab.startingPrompt
      ? (coldStartTs ?? fallbackTurnStart)
      : (coldStartTs ?? anchorUserTs ?? fallbackTurnStart);

  const markdownNavValue = useMemo(() => ({ tabId: tab.id }), [tab.id]);
  const tailSignature = useMemo(
    () => computeChatTailSignature(items, preview?.length ?? 0, tab.startingPrompt),
    [items, preview?.length, tab.startingPrompt],
  );

  // Track unread updates arriving while the user is scrolled up reading earlier content.
  useEffect(() => {
    const prev = prevTailSigRef.current;
    if (prev.tabId !== tab.id) {
      prevTailSigRef.current = { tabId: tab.id, sig: tailSignature };
      setHasUnread(false);
      return;
    }
    if (prev.sig && prev.sig !== tailSignature && !pinnedRef.current) {
      setHasUnread(true);
    }
    prevTailSigRef.current = { tabId: tab.id, sig: tailSignature };
  }, [tab.id, tailSignature]);

  // Auto-follow bottom when pinned and content updates.
  useEffect(() => {
    const el = scrollRef.current;
    if (!visible || !el || !pinnedRef.current || el.clientHeight <= 0) return;
    if (!jumpingToBottomRef.current && Date.now() < programmaticScrollUntilRef.current) return;
    if (useApp.getState().chatScrollRequest?.tabId === tab.id) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    seedRestoredChatScroll(tab.id, { scrollTop: el.scrollTop, atBottom: true });
    if (jumpingToBottomRef.current) {
      clearJumpTimeout();
      jumpingToBottomRef.current = false;
      programmaticScrollUntilRef.current = 0;
    }
  }, [items, preview, tab.id, tab.startingPrompt, turnActivity?.label, atBottom, visible]);

  const applyPendingRestoreScroll = useCallback((): boolean => {
    const targetTop = pendingRestoreScrollTopRef.current;
    if (targetTop === null) return false;
    if (!contentRef.current?.querySelector("[data-message-rows]")?.childElementCount) return false;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 1) return false;
    const clamped = Math.max(0, Math.min(restoredTop(el, getRestoredChatScroll(tab.id), targetTop), el.scrollHeight - el.clientHeight));
    pendingRestoreScrollTopRef.current = null;
    pinnedRef.current = false;
    programmaticScrollUntilRef.current = Date.now() + 200;
    el.scrollTop = clamped;
    lastScrollTopRef.current = clamped;
    seedRestoredChatScroll(tab.id, chatSnapshot(el, false));
    const dist = distanceFromBottom(el.scrollHeight, clamped, el.clientHeight);
    setAtBottom(false);
    setShowJumpButton(dist > PIN_REATTACH_THRESHOLD_PX);
    return true;
  }, [tab.id]);

  // Keep pinned to bottom when rendered content resizes (streaming markdown, images, tool cards).
  useEffect(() => {
    if (!visible || typeof ResizeObserver === "undefined") return;
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight <= 0) return;
      if (useApp.getState().chatScrollRequest?.tabId === tab.id) return;
      if (pendingRestoreScrollTopRef.current !== null) {
        applyPendingRestoreScroll();
        return;
      }
      if (!pinnedRef.current) {
        const dist = distanceFromBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
        if (el.scrollHeight <= el.clientHeight + 4) {
          pinnedRef.current = true;
          setAtBottom(true);
          setShowJumpButton(false);
          setHasUnread(false);
        } else {
          setShowJumpButton(dist > PIN_REATTACH_THRESHOLD_PX);
        }
        return;
      }
      if (!jumpingToBottomRef.current && Date.now() < programmaticScrollUntilRef.current) return;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      seedRestoredChatScroll(tab.id, { scrollTop: el.scrollTop, atBottom: true });
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [applyPendingRestoreScroll, tab.id, visible, isEmpty]);

  useEffect(() => {
    return registerChatScrollSnapshot(tab.id, () => {
      const el = scrollRef.current;
      if (el && el.clientHeight > 0 && pendingRestoreScrollTopRef.current === null) {
        return chatSnapshot(el, pinnedRef.current);
      }
      return getRestoredChatScroll(tab.id) ?? null;
    });
  }, [tab.id]);

  // Apply persisted non-bottom scroll position once restored messages finish rendering.
  useEffect(() => {
    if (!visible || items.length === 0) return;
    applyPendingRestoreScroll();
  }, [applyPendingRestoreScroll, items.length, visible]);

  useLayoutEffect(() => {
    if (!visible || useApp.getState().chatScrollRequest?.tabId === tab.id) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0) return;
    const saved = getRestoredChatScroll(tab.id);
    const pinned = saved?.atBottom ?? true;
    pinnedRef.current = pinned;
    pendingRestoreScrollTopRef.current =
      !pinned && saved && !contentRef.current?.querySelector("[data-message-rows]")?.childElementCount ? saved.scrollTop : null;
    clearJumpTimeout();
    jumpingToBottomRef.current = false;
    programmaticScrollUntilRef.current = pinned ? 0 : Date.now() + 200;
    el.scrollTop = pinned ? el.scrollHeight : restoredTop(el, saved, saved?.scrollTop ?? 0);
    lastScrollTopRef.current = el.scrollTop;
    const dist = distanceFromBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
    setAtBottom(pinned);
    setShowJumpButton(!pinned && dist > PIN_REATTACH_THRESHOLD_PX);
    if (pinned) setHasUnread(false);
  }, [tab.id, visible]);

  function scrollToEntry(target: HTMLElement, behavior: ScrollBehavior) {
    const el = scrollRef.current;
    if (!el) return;
    const rawTop = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 28;
    const top = Math.max(0, Math.min(rawTop, el.scrollHeight - el.clientHeight));
    const dist = distanceFromBottom(el.scrollHeight, top, el.clientHeight);
    const pinned = dist < BOTTOM_THRESHOLD_PX;
    pinnedRef.current = pinned;
    clearJumpTimeout();
    jumpingToBottomRef.current = false;
    programmaticScrollUntilRef.current = Date.now() + (behavior === "smooth" ? 700 : 200);
    lastScrollTopRef.current = top;
    setAtBottom(pinned);
    setShowJumpButton(!pinned && dist > PIN_REATTACH_THRESHOLD_PX);
    if (pinned) setHasUnread(false);
    seedRestoredChatScroll(tab.id, { scrollTop: top, atBottom: pinned });
    el.scrollTo({ top, behavior });
    if (behavior === "instant") {
      windowRef.current?.reveal(target);
      seedRestoredChatScroll(tab.id, chatSnapshot(el, pinned));
    }
  }

  // Handle explicit provenance turn jumps.
  useEffect(() => {
    if (!visible || !chatScrollRequest || chatScrollRequest.tabId !== tab.id) return;

    const req = chatScrollRequest;
    if (req.search && (tab.task?.restored || tab.chat.acp?.replay || tab.chat.status === "starting")) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;

      let matchedEl: HTMLElement | null = null;

      if (req.search) {
        if (!searchTarget) {
          useApp.getState().showToast(msg("已打开会话，无法定位原轮次"), "info");
          useApp.getState().clearChatScrollRequest(req.seq);
          return;
        }
        matchedEl = el.querySelector<HTMLElement>("[data-message-rows]")?.children[searchTarget.index] as HTMLElement | null;
      } else if (req.anchorItemId) {
        matchedEl = el.querySelector<HTMLElement>(
          `[data-chat-item-id="${escapeAttrValue(req.anchorItemId)}"]`,
        );
      }
      if (!matchedEl && typeof req.turnIndex === "number") {
        matchedEl = el.querySelector<HTMLElement>(
          `[data-chat-turn-index="${req.turnIndex}"]`,
        );
      }
      if (matchedEl) {
        pendingRestoreScrollTopRef.current = null;
        if (req.search && searchTarget) {
          const blocks = matchedEl.querySelectorAll<HTMLElement>(
            `[data-message-part="${escapeAttrValue(searchTarget.itemId)}"]`,
          );
          const roots = blocks.length ? [...blocks] : [matchedEl];
          const collect = (term: string) => roots.flatMap(root => collectDomTextMatches(root, term, false));
          let ranges = collect(req.search.query);
          if (!ranges.length) ranges = req.search.query.split(/\s+/).filter(Boolean).flatMap(collect);
          scrollToEntry(matchedEl, "instant");
          clearOwnedFindHighlights(searchOwner.current);
          if (ranges.length) {
            paintOwnedFindHighlights(searchOwner.current, [], ranges.slice(0, MAX_CHAT_FIND_RANGES));
            const rect = ranges[0].getBoundingClientRect();
            const box = el.getBoundingClientRect();
            if (rect.height && (rect.top < box.top || rect.bottom > box.bottom - 24)) {
              el.scrollTop += rect.top - box.top - el.clientHeight / 3;
              pinnedRef.current = false;
              setAtBottom(false);
              seedRestoredChatScroll(tab.id, chatSnapshot(el, false));
            }
          }
        } else scrollToEntry(matchedEl, matchedEl.ariaHidden === "true" ? "instant" : "smooth");
      }

      if (req.highlight) {
        const matchedItemId = matchedEl?.getAttribute("data-chat-item-id") ?? null;
        setHighlightedAnchor({
          itemId: matchedItemId ?? req.anchorItemId ?? null,
          turnIndex: typeof req.turnIndex === "number" ? req.turnIndex : null,
          entryIndex: searchTarget?.index,
          key: req.seq,
        });
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          clearOwnedFindHighlights(searchOwner.current);
          setHighlightedAnchor((curr) => (curr?.key === req.seq ? null : curr));
        }, 1900);
      }

      useApp.getState().clearChatScrollRequest(req.seq);
    });

    return () => cancelAnimationFrame(raf);
  }, [chatScrollRequest, tab.id, displayEntries.length, visible, tab.task?.restored, tab.chat.acp?.replay, tab.chat.status, searchTarget]);

  const forkingTarget = useApp((state) => state.forkingTabs[tab.id] ?? null);
  const recallingItemId = useApp((state) => state.recallingTabs[tab.id] ?? null);

  const readActiveChatSelection = (): { text: string; range: Range } | null => {
    const root = scrollRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;

    const anchorEl =
      sel.anchorNode?.nodeType === Node.ELEMENT_NODE
        ? (sel.anchorNode as HTMLElement)
        : sel.anchorNode?.parentElement;
    if (anchorEl?.closest("input, textarea, [contenteditable='true']")) return null;

    const inRoot =
      (sel.anchorNode && root.contains(sel.anchorNode)) ||
      (sel.focusNode && root.contains(sel.focusNode));
    if (!inRoot) return null;

    const hasChatItem = Boolean(
      closestChatItemElement(sel.anchorNode) || closestChatItemElement(sel.focusNode),
    );
    if (!hasChatItem) return null;

    const text = normalizeQuotedText(sel.toString());
    if (!text) return null;

    return { text, range: sel.getRangeAt(0) };
  };

  const openSelectionToolbar = (pointerHint?: { x: number; y: number }) => {
    const root = scrollRef.current;
    const selected = readActiveChatSelection();
    if (!root || !selected) {
      setQuoteMenu((prev) => (prev?.mode === "selection" ? null : prev));
      return;
    }

    const { text, range } = selected;
    const rects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0 || r.height > 0,
    );
    let minTop = Infinity;
    let maxBottom = -Infinity;
    let minLeft = Infinity;
    let maxRight = -Infinity;
    if (rects.length > 0) {
      for (const r of rects) {
        if (r.top < minTop) minTop = r.top;
        if (r.bottom > maxBottom) maxBottom = r.bottom;
        if (r.left < minLeft) minLeft = r.left;
        if (r.right > maxRight) maxRight = r.right;
      }
    } else {
      const box = range.getBoundingClientRect();
      minTop = box.top;
      maxBottom = box.bottom;
      minLeft = box.left;
      maxRight = box.right;
    }

    const toolbarWidth = allowSideChat ? 248 : 112;
    const toolbarHeight = 36;
    const rootRect = root.getBoundingClientRect();

    const anchorCenterX = Number.isFinite(minLeft) && Number.isFinite(maxRight)
      ? (minLeft + maxRight) / 2
      : (pointerHint?.x ?? rootRect.left + rootRect.width / 2);
    const anchor: SelectionMenuAnchor = {
      centerX: anchorCenterX,
      minTop,
      maxBottom,
      rootTop: rootRect.top,
      rootBottom: rootRect.bottom,
      pointerY: pointerHint?.y,
    };
    const { left, top } = computeSelectionToolbarPosition({
      anchor,
      width: toolbarWidth,
      height: toolbarHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });

    setQuoteMenu({ mode: "selection", left, top, text, anchor });
  };

  useLayoutEffect(() => {
    const el = quoteMenuRef.current;
    if (!quoteMenu || !el) return;
    const rect = el.getBoundingClientRect();
    const pos =
      quoteMenu.mode === "selection" && quoteMenu.anchor
        ? computeSelectionToolbarPosition({
            anchor: quoteMenu.anchor,
            width: rect.width,
            height: rect.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          })
        : clampPopoverPosition({
            x: quoteMenu.left,
            y: quoteMenu.top,
            width: rect.width,
            height: rect.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          });
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [quoteMenu, allowSideChat, lang]);

  useEffect(() => {
    setQuoteMenu(null);
    selectingInMessagesRef.current = false;
    if (selectionRafRef.current !== null) {
      cancelAnimationFrame(selectionRafRef.current);
      selectionRafRef.current = null;
    }
  }, [tab.id, visible]);

  useEffect(() => {
    if (!visible) return;
    const scheduleShow = (pointerHint?: { x: number; y: number }) => {
      if (selectionRafRef.current !== null) {
        cancelAnimationFrame(selectionRafRef.current);
      }
      selectionRafRef.current = requestAnimationFrame(() => {
        selectionRafRef.current = null;
        openSelectionToolbar(pointerHint);
      });
    };

    const onWindowMouseUp = (event: MouseEvent) => {
      if (!selectingInMessagesRef.current) return;
      selectingInMessagesRef.current = false;
      if (event.button !== 0) return;
      scheduleShow({ x: event.clientX, y: event.clientY });
    };

    const onDocumentKeyUp = (event: KeyboardEvent) => {
      if (!event.shiftKey) return;
      if (
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        scheduleShow();
      }
    };

    const onSelectionChange = () => {
      if (selectingInMessagesRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setQuoteMenu((prev) => (prev?.mode === "selection" ? null : prev));
      }
    };

    window.addEventListener("mouseup", onWindowMouseUp);
    document.addEventListener("keyup", onDocumentKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("mouseup", onWindowMouseUp);
      document.removeEventListener("keyup", onDocumentKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      if (selectionRafRef.current !== null) {
        cancelAnimationFrame(selectionRafRef.current);
        selectionRafRef.current = null;
      }
    };
  }, [visible, tab.id, allowSideChat]);

  useEffect(() => {
    if (!quoteMenu) return;
    const close = () => setQuoteMenu(null);
    const onMouseDown = (event: MouseEvent) => {
      if (quoteMenuRef.current?.contains(event.target as Node)) return;
      setQuoteMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setQuoteMenu(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
    };
  }, [quoteMenu]);

  const handleMessageContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || target?.closest("img, input, textarea, [contenteditable='true']")) return;
    const selected = readActiveChatSelection();
    if (!selected) return;

    event.preventDefault();
    const filePath = markdownFilePathAt(target);
    const menuWidth = allowSideChat ? 196 : 164;
    const menuHeight = (allowSideChat ? 112 : 80) + (filePath ? 32 : 0);
    const { left, top } = clampPopoverPosition({
      x: event.clientX,
      y: event.clientY,
      width: menuWidth,
      height: menuHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setQuoteMenu({ mode: "context", left, top, text: selected.text, filePath });
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    pinnedRef.current = true;
    setAtBottom(true);
    setShowJumpButton(false);
    setHasUnread(false);
    clearJumpTimeout();
    if (el) {
      if (tabRunning || el.querySelector('[data-message-rows] > [aria-hidden="true"]')) {
        jumpingToBottomRef.current = false;
        programmaticScrollUntilRef.current = 0;
        el.scrollTop = el.scrollHeight;
      } else {
        const timeoutMs = 650;
        jumpingToBottomRef.current = true;
        programmaticScrollUntilRef.current = Date.now() + timeoutMs;
        jumpTimeoutRef.current = setTimeout(() => {
          jumpTimeoutRef.current = null;
          if (!jumpingToBottomRef.current) return;
          jumpingToBottomRef.current = false;
          programmaticScrollUntilRef.current = 0;
          const cur = scrollRef.current;
          if (!cur || cur.clientHeight <= 0) return;
          const dist = distanceFromBottom(cur.scrollHeight, cur.scrollTop, cur.clientHeight);
          if (dist > PIN_REATTACH_THRESHOLD_PX) {
            pinnedRef.current = false;
            setAtBottom(false);
            setShowJumpButton(true);
            seedRestoredChatScroll(tab.id, { scrollTop: cur.scrollTop, atBottom: false });
          }
        }, timeoutMs);
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      }
      lastScrollTopRef.current = el.scrollHeight;
      seedRestoredChatScroll(tab.id, { scrollTop: el.scrollHeight, atBottom: true });
    }
  };

  const beforeFindJump = useCallback(() => {
    clearJumpTimeout();
    programmaticScrollUntilRef.current = 0;
    jumpingToBottomRef.current = false;
    pinnedRef.current = false;
    setAtBottom(false);
  }, []);

  const chatFind = useChatFind({
    scope: "main_chat",
    scopeKey: tab.id,
    active: visible,
    containerRef: contentRef,
    scrollContainerRef: scrollRef,
    onBeforeJump: beforeFindJump,
  });
  const contextFilePath = quoteMenu?.filePath;

  return (
    <TranslationVisible value={visible}>
      <MarkdownNavigationProvider value={markdownNavValue}>
      <div data-find-scope="main_chat" className="relative min-h-0 flex-1">
        {chatFind.open && (
          <ChatFindBar
            query={chatFind.query}
            caseSensitive={chatFind.caseSensitive}
            activeIndex={chatFind.activeIndex}
            matchCount={chatFind.matchCount}
            inputRef={chatFind.inputRef}
            onQueryChange={chatFind.setQuery}
            onToggleCaseSensitive={chatFind.toggleCaseSensitive}
            onStep={chatFind.step}
            onClose={chatFind.close}
            className="absolute right-4 top-3 z-30"
          />
        )}
        <div
          ref={scrollRef}
          onContextMenu={handleMessageContextMenu}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            const target = event.target as HTMLElement | null;
            if (target?.closest("button, input, textarea, [contenteditable='true']")) return;
            selectingInMessagesRef.current = true;
            setQuoteMenu(null);
          }}
          onWheel={(event) => {
            const el = event.currentTarget;
            if (event.deltaY < 0) {
              if (hasScrollableAncestorWithUpwardRoom(event.target, el)) return;
              clearJumpTimeout();
              programmaticScrollUntilRef.current = 0;
              if (el.scrollHeight > el.clientHeight + 4) {
                jumpingToBottomRef.current = false;
                pinnedRef.current = false;
                setAtBottom(false);
                if (
                  distanceFromBottom(el.scrollHeight, el.scrollTop, el.clientHeight) >
                  PIN_REATTACH_THRESHOLD_PX
                ) {
                  setShowJumpButton(true);
                }
              }
            } else {
              clearJumpTimeout();
              programmaticScrollUntilRef.current = 0;
              jumpingToBottomRef.current = false;
            }
          }}
          onPointerDown={() => {
            clearJumpTimeout();
            programmaticScrollUntilRef.current = 0;
            jumpingToBottomRef.current = false;
          }}
          onKeyDown={(event) => {
            if (
              event.key === "ArrowUp" ||
              event.key === "PageUp" ||
              event.key === "Home"
            ) {
              const el = event.currentTarget;
              if (hasScrollableAncestorWithUpwardRoom(event.target, el)) return;
              if (el.scrollHeight > el.clientHeight + 4) {
                clearJumpTimeout();
                programmaticScrollUntilRef.current = 0;
                jumpingToBottomRef.current = false;
                pinnedRef.current = false;
                setAtBottom(false);
              }
            }
          }}
          onScroll={(event) => {
            if (quoteMenu) setQuoteMenu(null);
            const el = event.currentTarget;
            if (!visible || el.clientHeight <= 0) return;
            const now = Date.now();
            if (
              jumpingToBottomRef.current &&
              now >= programmaticScrollUntilRef.current
            ) {
              clearJumpTimeout();
              jumpingToBottomRef.current = false;
              programmaticScrollUntilRef.current = 0;
              if (
                distanceFromBottom(el.scrollHeight, el.scrollTop, el.clientHeight) >
                PIN_REATTACH_THRESHOLD_PX
              ) {
                pinnedRef.current = false;
              }
            }
            if (!jumpingToBottomRef.current && now < programmaticScrollUntilRef.current) {
              lastScrollTopRef.current = el.scrollTop;
              if (pendingRestoreScrollTopRef.current === null) {
                seedRestoredChatScroll(tab.id, chatSnapshot(el, pinnedRef.current));
              }
              return;
            }
            const next = resolveScrollFollowOnScroll({
              currentlyPinned: pinnedRef.current,
              jumpingToBottom: jumpingToBottomRef.current,
              scrollTop: el.scrollTop,
              prevScrollTop: lastScrollTopRef.current,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
            });
            lastScrollTopRef.current = el.scrollTop;
            pinnedRef.current = next.pinned;
            jumpingToBottomRef.current = next.jumpingToBottom;
            if (!next.jumpingToBottom) {
              clearJumpTimeout();
              if (next.pinned) {
                programmaticScrollUntilRef.current = 0;
              }
            }
            seedRestoredChatScroll(tab.id, chatSnapshot(el, next.pinned));
            pendingRestoreScrollTopRef.current = null;
            notifyWorkspaceChatScrollChanged(tab.id);
            setAtBottom(next.pinned);
            setShowJumpButton(next.showScrollButton);
            if (next.pinned) setHasUnread(false);
          }}
          className="h-full overflow-y-auto"
        >
          {isEmpty ? (
            <div className="@container flex min-h-full w-full flex-col items-center justify-center pb-12">
              <WelcomeGreeting />
            </div>
          ) : (
            <div ref={contentRef} className="mx-auto flex w-full min-w-0 max-w-[780px] flex-col gap-6 px-6 py-6">
              {preview?.map(({ role, text }, index) => role === "user" ? (
                <div key={index} className="max-w-[82%] select-text self-end whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] bg-user-bubble px-4 py-2.5 text-prose leading-[1.6] text-user-bubble-ink">
                  <UserBubbleContent text={text} />
                </div>
              ) : <Markdown key={index} text={text} hideImages />)}
              <MessageWindow ref={windowRef} key={tab.id} entries={displayEntries} full={chatFind.open}
                initialRow={initialRestoredScroll?.chatAnchor?.index}
                target={searchTarget?.index ?? highlightedAnchor?.entryIndex ?? -1} renderEntry={(index) => {
                const { entry, turnIndex, turnUser, isTurnReadOnly, turnIsLive, isLastGroupOfTurn } = entriesWithMeta[index];
                if (entry.kind === "user") {
                  const isHighlighted = Boolean(
                    highlightedAnchor &&
                      ((highlightedAnchor.itemId && highlightedAnchor.itemId === entry.item.id) ||
                        (highlightedAnchor.turnIndex !== null &&
                          highlightedAnchor.turnIndex === turnIndex)),
                  );
                  return (
                    <UserItemView
                      key={entry.item.id}
                      item={entry.item}
                      turnIndex={turnIndex}
                      highlighted={isHighlighted}
                      tabId={tab.id}
                      cwd={tab.cwd}
                      tabRunning={tabRunning}
                      allowRecall={tab.harness === "claude" || (tab.harness === "codex" && tab.live && !!entry.item.codexRevertId)}
                      recallingItemId={recallingItemId}
                    />
                  );
                }
                if (entry.kind === "notice") {
                  return <NoticeItemView key={entry.item.id} item={entry.item} tabId={tab.id} />;
                }
                const isHighlighted = Boolean(
                  highlightedAnchor &&
                    ((highlightedAnchor.itemId && highlightedAnchor.itemId === entry.id) ||
                      (highlightedAnchor.turnIndex !== null && highlightedAnchor.turnIndex === turnIndex)),
                );
                const acpForkTargetId = hasCapability(tab.harness, "session.forkAt") ? acpForkItemId(entry) : null;
                return (
                  <AssistantTurnGroupView
                    key={entry.id}
                    group={entry}
                    revealProcess={searchTarget?.index === index && searchTarget.process}
                    turnIndex={turnIndex}
                    turnUserId={turnUser?.id ?? null}
                    turnUserText={turnUser?.text ?? null}
                    isTurnReadOnly={isTurnReadOnly}
                    turnIsLive={turnIsLive}
                    isLastGroupOfTurn={isLastGroupOfTurn}
                    highlighted={isHighlighted}
                    tabId={tab.id}
                    sessionKey={sessionKey}
                    cwd={tab.cwd}
                    allowFork={tab.harness === "claude" || Boolean(acpForkTargetId) || (hasCapability(tab.harness, "session.fork") && entry.id === lastForkTurnId)}
                    acpFork={tab.harness !== "claude"}
                    acpForkTargetId={acpForkTargetId}
                    forkDisabled={tabRunning || !tab.chat.sessionId}
                    forkingTarget={forkingTarget}
                    isLatestCompletedTurn={entry.id === lastCompletedTurnId}
                    turnActivity={entry.isLive ? turnActivity : null}
                    turnStartedAt={turnStartedAt}
                    subagents={entry.subagentIds.length > 0 || entry.isLive ? tab.chat.subagents : undefined}
                  />
                );
              }} />
              {tab.startingPrompt && (
                <div className="flex min-w-0 flex-col items-end gap-1.5">
                  <div className="min-w-0 max-w-[82%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] bg-user-bubble px-4 py-2.5 text-prose leading-[1.6] text-user-bubble-ink">
                    <UserBubbleContent text={tab.startingPrompt} />
                  </div>
                </div>
              )}
              {turnActivity && !hasLiveAssistantTurn && (
                <TurnActivityHeader activity={turnActivity} startedAt={turnStartedAt} />
              )}
            </div>
          )}
        </div>

        {visible && turns.length > 0 && (
          <TurnNavigation
            key={tab.id}
            turns={turns}
            scrollRef={scrollRef}
            onJump={(target) => scrollToEntry(target, "instant")}
          />
        )}

        {showJumpButton && (
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label={hasUnread ? msg("有新消息") : msg("回到底部")}
            className="popover-panel absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-ui-sm font-medium text-ink transition-colors hover:bg-hover"
          >
            {hasUnread && (
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full bg-blue ${tabRunning ? "pulse-dot" : ""}`}
              />
            )}
            <IconArrowDown size={13} />
            <span>{hasUnread ? msg("有新消息") : msg("回到底部")}</span>
          </button>
        )}

        {quoteMenu &&
          createPortal(
            <div
              ref={quoteMenuRef}
              role="menu"
              aria-label={msg("消息操作菜单")}
              style={{ top: quoteMenu.top, left: quoteMenu.left }}
              className={
                quoteMenu.mode === "selection"
                  ? "popover-panel fixed z-50 flex w-max max-w-[calc(100vw-16px)] items-center gap-0.5 p-1"
                  : "popover-panel fixed z-50 flex min-w-[164px] w-max max-w-[calc(100vw-16px)] flex-col gap-0.5 p-1"
              }
              onContextMenu={(event) => event.preventDefault()}
            >
              <button
                type="button"
                role="menuitem"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const quoted = quoteMenu.text;
                  setQuoteMenu(null);
                  window.getSelection()?.removeAllRanges();
                  useApp.getState().insertQuoteIntoDraft(quoted, tab.id);
                }}
                className="flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconQuote size={13} className="shrink-0 text-muted" />
                <span className="truncate">{msg("引用回复")}</span>
              </button>
              {allowSideChat && (
                <>
                  {quoteMenu.mode === "selection" && (
                    <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line" />
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const quoted = quoteMenu.text;
                      setQuoteMenu(null);
                      window.getSelection()?.removeAllRanges();
                      useApp.getState().askInSideChat(quoted, tab.id);
                    }}
                    className="flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                  >
                    <IconSideChat size={13} className="shrink-0 text-muted" />
                    <span className="truncate">{msg("在侧边聊天中提问")}</span>
                  </button>
                </>
              )}
              {quoteMenu.mode === "context" && (
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const copied = quoteMenu.text;
                    setQuoteMenu(null);
                    void writeClipboardText(copied).then((ok) => {
                      const { showToast } = useApp.getState();
                      if (ok) showToast(msg("已复制"), "info");
                      else showToast(msg("复制失败"), "error");
                    });
                  }}
                  className="flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <IconCopy size={13} className="shrink-0 text-muted" />
                  <span className="truncate">{msg("复制")}</span>
                </button>
              )}
              {contextFilePath && (
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setQuoteMenu(null);
                    void copyFilePath(contextFilePath);
                  }}
                  className="flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <IconCopy size={13} className="shrink-0 text-muted" />
                  <span className="truncate">{msg("复制文件路径")}</span>
                </button>
              )}
            </div>,
            document.body,
          )}
      </div>
      </MarkdownNavigationProvider>
    </TranslationVisible>
  );
}

function RevertDialog({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  useUiLanguage();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={msg("撤回这轮及后续对话？")}
      onCancel={onCancel}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => { if (event.target === event.currentTarget) onCancel(); }}
      className="popover-panel m-auto w-[min(320px,90vw)] p-0 text-ui text-ink backdrop:bg-black/15"
    >
      <div className="p-4">
        <h2 className="font-medium">{msg("撤回这轮及后续对话？")}</h2>
        <p className="mt-1 text-ui-sm text-muted">{msg("文件改动会保留。")}</p>
        <div className="mt-4 flex justify-end gap-2 text-ui-sm">
          <button type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-muted transition-colors hover:bg-hover hover:text-ink">
            {msg("取消")}
          </button>
          <button type="button" onClick={onConfirm} className="rounded-lg bg-danger px-3 py-1.5 font-medium text-white transition-colors hover:bg-danger/90">
            {msg("撤回")}
          </button>
        </div>
      </div>
    </dialog>
  );
}

const UserItemView = memo(function UserItemView({
  item,
  turnIndex,
  highlighted,
  tabId,
  cwd,
  tabRunning,
  allowRecall,
  recallingItemId,
}: {
  item: Extract<Item, { kind: "user" }>;
  turnIndex: number | null;
  highlighted: boolean;
  tabId: string;
  cwd?: string;
  tabRunning: boolean;
  allowRecall: boolean;
  recallingItemId: string | null;
}) {
  useUiLanguage();
  const { recallMessage } = useApp.getState();
  const [confirming, setConfirming] = useState(false);
  const canRecall = allowRecall && !tabRunning && recallingItemId === null;
  useEffect(() => {
    if (!canRecall) setConfirming(false);
  }, [canRecall]);
  const [previewMediaIndex, setPreviewMediaIndex] = useState<number | null>(null);
  const [hoveredMediaId, setHoveredMediaId] = useState<string | null>(null);
  const isThisRecalling = recallingItemId === item.id;
  const isAnyRecalling = recallingItemId !== null;
  const imageIds = new Set(item.images.map((img) => img.id));
  const videoAttachments = useMemo(
    () => (item.attachments ?? []).filter((att) => att.kind === "video"),
    [item.attachments],
  );
  const pillAttachments = (item.attachments ?? []).filter(
    (att) =>
      att.kind !== "video" &&
      !(att.kind === "image" && (imageIds.has(att.id) || (att.mediaType && att.data))),
  );
  const mediaItems = useMemo<MediaPreviewItem[]>(() => {
    const attachmentById = new Map((item.attachments ?? []).map((att) => [att.id, att]));
    return [
      ...item.images.map((img, idx) => {
        const att = attachmentById.get(img.id);
        return {
          id: img.id,
          kind: "image" as const,
          label: msg("图片 {index}", { index: idx + 1 }),
          index: idx + 1,
          mediaType: img.mediaType,
          data: img.data,
          ...(att?.name ? { name: att.name } : {}),
          ...(att?.path ? { path: att.path } : {}),
          ...(att?.size !== undefined ? { size: att.size } : {}),
        };
      }),
      ...videoAttachments.map((att) => ({
        id: att.id,
        kind: "video" as const,
        label: attachmentDisplayLabel(att),
        name: att.name,
        path: att.path,
        size: att.size,
        index: att.index,
        mediaType: att.mediaType,
        previewUrl: att.previewUrl,
      })),
    ];
  }, [item.images, item.attachments, videoAttachments]);
  const hasSegments = Boolean(item.segments && item.segments.length > 0);
  const copyText = item.text || (item.segments ? segmentsToPlainText(item.segments) : "");
  const timeLabel = formatClockTime(item.timestamp);

  return (
    <div
      data-chat-item-id={item.id}
      data-chat-turn-index={turnIndex !== null ? String(turnIndex) : undefined}
      className={`${item.inlineReply ? "" : "chat-question"} group flex min-w-0 flex-col items-end gap-1.5 ${highlighted ? "chat-turn-highlight" : ""}`}
    >
      <UserMessageAttachments
        tabId={tabId}
        cwd={cwd}
        media={mediaItems}
        files={pillAttachments}
        onPreview={setPreviewMediaIndex}
        highlightedMediaId={hoveredMediaId}
      />
      {(hasSegments || item.text) && (
        <div className="min-w-0 max-w-[82%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] bg-user-bubble px-4 py-2.5 text-prose leading-[1.6] text-user-bubble-ink">
          <UserBubbleContent
            segments={item.segments}
            text={item.text}
            media={mediaItems}
            onPreviewMedia={setPreviewMediaIndex}
            onHoverMedia={setHoveredMediaId}
          />
        </div>
      )}

      {confirming && canRecall && (
        <RevertDialog
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void recallMessage(tabId, item.id);
          }}
        />
      )}

      {previewMediaIndex !== null && (
        <MediaLightbox
          items={mediaItems}
          index={previewMediaIndex}
          cwd={cwd}
          onChangeIndex={setPreviewMediaIndex}
          onClose={() => setPreviewMediaIndex(null)}
        />
      )}

      <div
        className={`flex items-center gap-1 text-ui-xs text-muted transition-opacity ${
          isThisRecalling
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
        }`}
      >
        {timeLabel && <span className="px-1 text-code-sm text-subtle">{timeLabel}</span>}
        {copyText && <CopyButton text={copyText} title={msg("复制")} />}
        {allowRecall && <button
          type="button"
          disabled={tabRunning || isAnyRecalling}
          aria-busy={isThisRecalling}
          onClick={() => {
            if (item.codexRevertId) setConfirming(true);
            else void recallMessage(tabId, item.id);
          }}
          title={tabRunning ? msg("运行中不可撤回，请先停止") : msg("撤回消息")}
          aria-label={msg("撤回消息")}
          className={`inline-flex items-center justify-center rounded-md px-1.5 py-1 text-ui-xs transition-colors ${
            isThisRecalling
              ? "bg-hover text-ink disabled:opacity-85"
              : "text-muted hover:bg-hover hover:text-ink disabled:hover:bg-transparent disabled:hover:text-muted"
          }`}
        >
          {isThisRecalling ? (
            <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
          ) : (
            <IconUndo size={13} />
          )}
        </button>}
      </div>
    </div>
  );
});

const NoticeItemView = memo(function NoticeItemView({
  item,
  tabId,
}: {
  item: Extract<Item, { kind: "notice" }>;
  tabId: string;
}) {
  useUiLanguage();
  if (item.task) return <TaskNotice item={item} tabId={tabId} />;
  if (item.divider) {
    return (
      <div className="my-1 flex items-center gap-3">
        <div className="h-px flex-1 bg-line" />
        <span className="shrink-0 rounded-full border border-line bg-surface px-3 py-0.5 text-ui-xs font-medium text-muted">
          {item.text || msg("上下文已压缩")}
        </span>
        <div className="h-px flex-1 bg-line" />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div
        className={`min-w-0 [overflow-wrap:anywhere] text-ui leading-[1.6] ${
          item.level === "error" ? "text-danger" : item.level === "warn" ? "text-warn" : "text-muted"
        }`}
      >
        {item.text}
        {item.unsent && (
          <button type="button" className="ml-2 rounded-md px-1.5 text-ui-sm text-blue hover:bg-hover"
            onClick={() => useApp.getState().recoverUnsent(tabId, item.id)}>
            {msg("恢复未发送的消息")}
          </button>
        )}
      </div>
      {item.detail && (
        <details className="group/err rounded-[10px] border border-line bg-surface/60">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-1.5 font-mono text-ui-xs text-muted transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
            <IconChevronRight
              size={13}
              className="shrink-0 transition-transform group-open/err:rotate-90"
            />
            <IconTerminal size={12.5} className="shrink-0" />
            <span>{msg("查看终端错误输出")}</span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-line/70 bg-code-block p-2.5 font-mono text-code leading-[1.55] text-muted select-text whitespace-pre-wrap break-all">
            {item.detail}
          </pre>
        </details>
      )}
    </div>
  );
});

function hasSubstantiveOutput(group: AssistantTurnGroup): boolean {
  return (
    group.finalTextBlocks.length > 0 ||
    Boolean(group.plan) ||
    group.toolCount > 0 ||
    group.subagentIds.length > 0 ||
    group.processSteps.some((step) => step.block.kind === "text")
  );
}

function formatSingleThinkingLabel(
  block: Extract<Block, { kind: "thinking" }>,
  group: AssistantTurnGroup,
): string {
  if (block.durationMs !== undefined) {
    return msg("已思考 · {duration}", { duration: formatSeconds(block.durationMs) });
  }
  if (group.turnEnd && !group.turnEnd.isError && !group.turnEnd.interrupted && group.turnEnd.durationMs > 0) {
    return msg("已思考 · {duration}", { duration: formatSeconds(group.turnEnd.durationMs) });
  }
  return msg("已思考");
}

function formatCompletedTurnLabel(group: AssistantTurnGroup): string {
  if (group.turnEnd && !group.turnEnd.isError && !group.turnEnd.interrupted) {
    return group.toolCount > 0
      ? msg("用时 {duration} · {count} 次调用", { duration: formatSeconds(group.turnEnd.durationMs), count: group.toolCount })
      : msg("用时 {duration}", { duration: formatSeconds(group.turnEnd.durationMs) });
  }
  if (group.thinkingDurationMs > 0) {
    return group.toolCount > 0
      ? msg("已思考 {duration} · {count} 次调用", { duration: formatSeconds(group.thinkingDurationMs), count: group.toolCount })
      : msg("已思考 · {duration}", { duration: formatSeconds(group.thinkingDurationMs) });
  }
  if (group.toolCount > 0) {
    return msg("已执行 {count} 个步骤", { count: group.toolCount });
  }
  if (group.subagentIds.length > 0) {
    return msg("已调用 {count} 个子智能体", { count: group.subagentIds.length });
  }
  return msg("思考过程");
}

const AssistantTurnGroupView = memo(function AssistantTurnGroupView({
  group,
  revealProcess,
  turnIndex,
  turnUserId,
  turnUserText,
  isTurnReadOnly,
  turnIsLive,
  isLastGroupOfTurn,
  highlighted,
  tabId,
  sessionKey,
  cwd,
  allowFork,
  acpFork,
  acpForkTargetId,
  forkDisabled,
  forkingTarget,
  isLatestCompletedTurn,
  turnActivity,
  turnStartedAt,
  subagents,
}: {
  group: AssistantTurnGroup;
  revealProcess: boolean;
  turnIndex: number | null;
  turnUserId: string | null;
  turnUserText: string | null;
  isTurnReadOnly: boolean;
  turnIsLive: boolean;
  isLastGroupOfTurn: boolean;
  highlighted: boolean;
  tabId: string;
  sessionKey: string;
  cwd: string;
  allowFork: boolean;
  acpFork: boolean;
  acpForkTargetId: string | null;
  forkDisabled: boolean;
  forkingTarget: string | null;
  isLatestCompletedTurn: boolean;
  turnActivity: TurnActivity | null;
  turnStartedAt: number;
  subagents?: Record<string, SubagentRecord>;
}) {
  useUiLanguage();
  const { forkFromMessage, forkAcpSession } = useApp.getState();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const sessionTurns = useReviewStore((s) => s.turnsBySession[sessionKey]) ?? EMPTY_REVIEW_TURNS;
  const isAnyForking = forkingTarget !== null;
  const isThisForking = acpFork
    ? acpForkTargetId !== null
      ? forkingTarget === acpForkTargetId
      : forkingTarget === "__acp__"
    : Boolean(group.lastAssistant && forkingTarget === group.lastAssistant.id);

  const hasSteps = group.processSteps.length > 0;
  const singleThinkingStep =
    group.isSingleThinking && group.processSteps[0]?.block.kind === "thinking"
      ? (group.processSteps[0] as ProcessStep & { block: Extract<Block, { kind: "thinking" }> })
      : null;
  const showProcessHeader = group.isLive || hasSteps;
  const defaultOpen = singleThinkingStep
    ? group.isLive
    : group.isLive || group.finalTextBlocks.length === 0;
  useLayoutEffect(() => {
    if (revealProcess) setManualOpen(true);
  }, [revealProcess]);
  const processOpen = manualOpen ?? defaultOpen;

  const copyText = useMemo(() => {
    if (group.finalTextBlocks.length > 0) {
      return group.finalTextBlocks.map((step) => step.block.text).join("\n\n");
    }
    return group.assistants
      .flatMap((assistant) =>
        assistant.blocks.filter((b): b is Extract<Block, { kind: "text" }> => b.kind === "text"),
      )
      .map((b) => b.text)
      .join("\n\n");
  }, [group.finalTextBlocks, group.assistants]);

  const turnUser = useMemo(
    () => (turnUserId !== null && turnUserText !== null ? { id: turnUserId, text: turnUserText } : null),
    [turnUserId, turnUserText],
  );

  const { files: turnChangedFiles, turnKey: matchedTurnKey } = useMemo(
    () =>
      resolveTurnChanges({
        assistants: group.assistants,
        isLive: turnIsLive,
        sessionTurns,
        turnUser,
        turnIndex,
        cwd,
        isTurnReadOnly,
        isLastGroupOfTurn,
      }),
    [
      group.assistants,
      turnIsLive,
      sessionTurns,
      turnUser,
      turnIndex,
      cwd,
      isTurnReadOnly,
      isLastGroupOfTurn,
    ],
  );

  const isInterrupted = group.isInterrupted;
  const timeLabel = formatAssistantTimestamp(group.lastAssistant?.timestamp);
  const tokenTotal =
    group.turnEnd && !group.turnEnd.isError && !isInterrupted
      ? group.turnEnd.inputTokens + group.turnEnd.cacheTokens + group.turnEnd.outputTokens
      : null;
  const errorText =
    !isInterrupted && group.turnEnd?.isError ? group.turnEnd.text || msg("本轮出错") : null;
  const substantive = hasSubstantiveOutput(group);
  const isAcpTailFork = acpFork && allowFork && acpForkTargetId === null;
  const showFooter =
    !group.isLive &&
    (Boolean(errorText) || (group.lastAssistant !== null && (!isInterrupted || substantive)) || (acpFork && allowFork));
  const isEmptySilentTurn =
    !group.isLive &&
    !group.plan &&
    !showProcessHeader &&
    group.finalTextBlocks.length === 0 &&
    !isInterrupted &&
    !errorText &&
    group.turnEnd !== null;
  const singleThinkingHasBody = Boolean(
    singleThinkingStep && (singleThinkingStep.block.text.length > 0 || singleThinkingStep.block.done),
  );
  const canToggleLive = hasSteps && (!singleThinkingStep || singleThinkingHasBody);
  const showingProcessBody =
    processOpen && hasSteps && (!singleThinkingStep || singleThinkingHasBody);
  const collapsedSubagentParts = useMemo(() => {
    if (group.subagentIds.length === 0) return [];
    return groupCollapsedSubagentIds(group.subagentIds, subagents).map((item) =>
      item.kind === "external" || item.subagentIds.length === 1
        ? {
            kind: "single" as const,
            subagentId: item.kind === "external" ? item.subagentId : item.subagentIds[0],
          }
        : {
            kind: "cluster" as const,
            key: `cluster-${item.subagentIds.join("-")}`,
            items: item.subagentIds.map((subagentId) => ({
              subagentId,
              steps: EMPTY_PROCESS_STEPS,
            })),
          },
    );
  }, [group.subagentIds, subagents]);

  return (
    <div
      data-chat-item-id={group.id}
      data-chat-turn-index={turnIndex !== null ? String(turnIndex) : undefined}
      className={`group flex min-w-0 flex-col ${highlighted ? "chat-turn-highlight" : ""}`}
    >
      <TurnPlanCard plan={group.plan} live={group.isLive}>
        {showProcessHeader && (
          group.isLive ? (
            <button
              type="button"
              disabled={!canToggleLive}
              aria-expanded={canToggleLive ? processOpen : undefined}
              onClick={() => {
                if (canToggleLive) setManualOpen(!processOpen);
              }}
              className={`-ml-2 mb-1.5 inline-flex items-center gap-1.5 self-start rounded-[8px] px-2 py-1 text-ui-sm transition-colors ${
                canToggleLive ? "cursor-pointer hover:bg-hover" : "cursor-default"
              }`}
            >
              {turnActivity ? (
                <TurnActivityInline activity={turnActivity} startedAt={turnStartedAt} />
              ) : (
                <span className="status-shimmer font-medium text-muted">{msg("正在思考")}</span>
              )}
              {canToggleLive &&
                (processOpen ? (
                  <IconChevronDown size={13} className="text-muted opacity-70" />
                ) : (
                  <IconChevronRight size={13} className="text-muted opacity-70" />
                ))}
            </button>
          ) : (
            <button
              type="button"
              aria-expanded={processOpen}
              onClick={() => setManualOpen(!processOpen)}
              className="-ml-2 inline-flex items-center gap-1.5 self-start rounded-[8px] px-2 py-1 text-ui text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <span>
                {singleThinkingStep
                  ? formatSingleThinkingLabel(singleThinkingStep.block, group)
                  : formatCompletedTurnLabel(group)}
              </span>
              {processOpen ? (
                <IconChevronDown size={13} className="opacity-70" />
              ) : (
                <IconChevronRight size={13} className="opacity-70" />
              )}
            </button>
          )
        )}
      </TurnPlanCard>

      {showingProcessBody ? (
        singleThinkingStep ? (
          <div className="mb-3 flex flex-col">
            <ThinkingContent block={singleThinkingStep.block} caret={singleThinkingStep.isStreamLive}
              allowTranslation={group.isLive || manualOpen === true} />
          </div>
        ) : (
          <ProcessTimeline
            steps={group.processSteps}
            tabId={tabId}
            sessionKey={sessionKey}
            live={group.isLive}
            subagents={subagents}
          />
        )
      ) : (
        group.subagentIds.length > 0 && (
          <div className="mb-2 mt-1.5 flex min-w-0 flex-col gap-1.5">
            {collapsedSubagentParts.map((item) =>
              item.kind === "single" ? (
                <SubagentActivityCard
                  key={item.subagentId}
                  subagentId={item.subagentId}
                  steps={EMPTY_PROCESS_STEPS}
                  record={subagents?.[item.subagentId]}
                  tabId={tabId}
                  compact
                  defaultOpen={false}
                />
              ) : (
                <SubagentParallelCluster
                  key={item.key}
                  items={item.items}
                  subagents={subagents}
                  tabId={tabId}
                  compact
                  defaultOpen={false}
                />
              ),
            )}
          </div>
        )
      )}

      {group.finalTextBlocks.length > 0 && (
        <MarkdownImageGalleryProvider
          texts={group.finalTextBlocks.map((step) => step.block.text)}
        >
          <div className={`flex min-w-0 flex-col gap-3 ${showProcessHeader ? "mt-1.5" : ""}`}>
            {group.finalTextBlocks.map((step, idx) => (
              <div
                key={`${step.itemId}-final-${idx}`}
                data-message-part={step.itemId}
                className={`min-w-0 ${step.isStreamLive ? "streaming-caret" : ""}`}
              >
                <Markdown text={step.block.text} streaming={step.isStreamLive} />
              </div>
            ))}
          </div>
        </MarkdownImageGalleryProvider>
      )}

      {isInterrupted && (
        <div
          className={`select-text text-prose leading-[1.6] text-muted ${
            group.finalTextBlocks.length > 0
              ? "mt-2.5"
              : showProcessHeader && !showingProcessBody
                ? "mt-1.5"
                : ""
          }`}
        >
          {msg("用户已取消执行")}
        </div>
      )}

      {isEmptySilentTurn && (
        <div className="select-text text-ui leading-[1.6] text-subtle">
          {msg("未收到模型输出")}
        </div>
      )}

      {turnChangedFiles.length > 0 && (
        <ChatChangesCard
          files={turnChangedFiles}
          tabId={tabId}
          editGroupId={group.id}
          turnKey={matchedTurnKey}
          turnIndex={turnIndex}
        />
      )}

      {showFooter && (
        <div
          className={`mt-2 flex flex-wrap items-center gap-1.5 text-ui-xs text-muted transition-opacity ${
            isLatestCompletedTurn || Boolean(errorText) || isAcpTailFork || isThisForking
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
          }`}
        >
          {copyText && <CopyButton text={copyText} title={msg("复制回复")} />}
          {group.turnEnd?.retried && <span>{msg("本轮已重试")}</span>}
          {allowFork && (acpFork || group.lastAssistant) && (
            <button
              type="button"
              onClick={() =>
                void (acpFork
                  ? forkAcpSession(tabId, acpForkTargetId)
                  : forkFromMessage(tabId, group.lastAssistant!.id))
              }
              disabled={(acpFork && forkDisabled) || isAnyForking}
              aria-busy={isThisForking}
              title={acpFork && acpForkTargetId === null ? msg("从会话末尾分叉") : msg("从此处分叉")}
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-ui-xs transition-colors ${
                isThisForking
                  ? "bg-hover text-ink disabled:opacity-85"
                  : "text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
              }`}
            >
              {isThisForking ? (
                <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
              ) : (
                <IconFork size={13} />
              )}
              <span>{msg("分叉")}</span>
            </button>
          )}
          {timeLabel && <span className="px-1 text-code-sm text-subtle">{timeLabel}</span>}
          {tokenTotal !== null && (
            <span className="px-1 text-code-sm text-subtle">
              {formatTokens(tokenTotal)} tokens
            </span>
          )}
          {errorText && <span className="px-1 font-mono text-ui-xs text-danger">{errorText}</span>}
        </div>
      )}
    </div>
  );
});

function processSummary(tools: number, thoughts: number): string {
  const parts: string[] = [];
  if (tools > 0) parts.push(msg("{count} 次工具调用", { count: tools }));
  if (thoughts > 0) parts.push(msg("{count} 段思考", { count: thoughts }));
  return parts.join(" · ");
}

const EmbeddedThinkingStep = memo(function EmbeddedThinkingStep({
  stepKey,
  block,
  caret,
  ready,
}: {
  stepKey: string;
  block: Extract<Block, { kind: "thinking" }>;
  caret: boolean;
  ready: boolean;
}) {
  const tabVisible = useContext(TranslationVisible);
  const translationEnabled = useApp(
    (state) => state.settings.translation.enabled && !state.tasksOpen && !state.settingsOpen && !state.switchingGuard,
  );
  const observe = ready && tabVisible && translationEnabled;
  const hostRef = useRef<HTMLDivElement>(null);
  const [schedule, setSchedule] = useState(INACTIVE_TRANSLATION_SCHEDULE);

  useEffect(() => {
    const el = hostRef.current;
    if (!observe || !el || typeof IntersectionObserver === "undefined") {
      setSchedule((prev) => (prev.active ? INACTIVE_TRANSLATION_SCHEDULE : prev));
      return;
    }

    let isInitial = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const initial = isInitial;
      isInitial = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!entry.isIntersecting) {
        setSchedule((prev) => (prev.active ? { active: false, priority: prev.priority } : prev));
        return;
      }
      const priority = nextVisibilityPriority();
      if (initial) {
        setSchedule((prev) =>
          prev.active && prev.priority === priority ? prev : { active: true, priority },
        );
      } else {
        timer = setTimeout(() => {
          timer = null;
          setSchedule((prev) =>
            prev.active && prev.priority === priority ? prev : { active: true, priority },
          );
        }, PROCESS_SCROLL_DEBOUNCE_MS);
      }
    });

    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [observe]);

  return (
    <div ref={hostRef} data-process-step-key={stepKey} className="flex min-w-0 flex-col gap-0.5">
      <ThinkingContent block={block} caret={caret} variant="embedded" schedule={schedule} />
    </div>
  );
});

const ProcessDetails = memo(function ProcessDetails({
  part,
  tabId,
  sessionKey,
  processKey,
  defaultOpen,
  live,
}: {
  part: Extract<ProcessPart, { kind: "details" }>;
  tabId: string;
  sessionKey: string;
  processKey: string;
  defaultOpen: boolean;
  live: boolean;
}) {
  useUiLanguage();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? defaultOpen;
  const [positioned, setPositioned] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const liveRef = useRef(live);
  liveRef.current = live;
  const positionedRef = useRef(false);
  const anchorRef = useRef<ScrollAnchor | undefined>(undefined);
  const followTailRef = useRef(false);
  const programmaticRef = useRef<{ top: number; until: number } | null>(null);

  const findAnchor = (root: HTMLElement): ScrollAnchor | undefined => {
    const content = contentRef.current;
    if (!content || content.children.length === 0) return undefined;
    const rootTop = root.getBoundingClientRect().top;
    const index = findScrollAnchorIndex(
      content.children.length,
      rootTop,
      (i) => content.children[i].getBoundingClientRect().bottom,
    );
    if (index < 0) return undefined;
    const el = content.children[index] as HTMLElement;
    const key = el.dataset.processStepKey;
    if (!key) return undefined;
    return { key, offset: el.getBoundingClientRect().top - rootTop };
  };

  const persistScroll = (root: HTMLElement) => {
    if (root.clientHeight <= 0) return;
    const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
    const atBottom = maxScroll - root.scrollTop < PROCESS_BOTTOM_THRESHOLD_PX;
    const anchor = findAnchor(root);
    anchorRef.current = anchor;
    saveProcessScrollState(sessionKeyRef.current, processKey, {
      scrollTop: root.scrollTop,
      atBottom,
      followTail: followTailRef.current,
      anchorKey: anchor?.key,
      anchorOffset: anchor?.offset,
    });
  };

  const queryStepElement = (key: string): HTMLElement | null => {
    const content = contentRef.current;
    if (!content) return null;
    return content.querySelector<HTMLElement>(`[data-process-step-key="${escapeAttrValue(key)}"]`);
  };

  const initializePosition = (root: HTMLElement) => {
    if (positionedRef.current || root.clientHeight <= 0) return;
    const saved = getProcessScrollState(sessionKeyRef.current, processKey);
    const initial = resolveProcessInitialScroll({
      saved,
      openPosition: useApp.getState().settings.processOpenPosition,
      scrollHeight: root.scrollHeight,
      clientHeight: root.clientHeight,
    });
    followTailRef.current = liveRef.current && initial.followTail;
    programmaticRef.current = { top: initial.scrollTop, until: Date.now() + 200 };
    root.scrollTop = initial.scrollTop;

    if (saved && !saved.followTail && saved.anchorKey && typeof saved.anchorOffset === "number") {
      const anchorEl = queryStepElement(saved.anchorKey);
      if (anchorEl) {
        const currentAnchorTop = anchorEl.getBoundingClientRect().top - root.getBoundingClientRect().top;
        const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
        const adjusted = computeScrollAnchorAdjustment(
          currentAnchorTop,
          saved.anchorOffset,
          root.scrollTop,
          maxScroll,
        );
        if (adjusted !== null) {
          programmaticRef.current = { top: adjusted, until: Date.now() + 200 };
          root.scrollTop = adjusted;
        }
      }
    }

    anchorRef.current = findAnchor(root);
    positionedRef.current = true;
    setPositioned(true);
  };

  useLayoutEffect(() => {
    if (!open) {
      positionedRef.current = false;
      setPositioned(false);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    initializePosition(root);

    return () => {
      if (positionedRef.current && root.clientHeight > 0) {
        persistScroll(root);
      }
      positionedRef.current = false;
    };
  }, [open, processKey]);

  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const root = scrollRef.current;
    const content = contentRef.current;
    if (!root || !content) return;
    const observer = new ResizeObserver(() => {
      if (root.clientHeight <= 0) return;
      if (!positionedRef.current) {
        initializePosition(root);
        return;
      }
      const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
      if (liveRef.current && followTailRef.current) {
        programmaticRef.current = { top: maxScroll, until: Date.now() + 150 };
        root.scrollTop = maxScroll;
        persistScroll(root);
        return;
      }
      const anchor = anchorRef.current;
      if (anchor) {
        const anchorEl = queryStepElement(anchor.key);
        if (anchorEl) {
          const currentAnchorTop = anchorEl.getBoundingClientRect().top - root.getBoundingClientRect().top;
          const nextTop = computeScrollAnchorAdjustment(
            currentAnchorTop,
            anchor.offset,
            root.scrollTop,
            maxScroll,
          );
          if (nextTop !== null) {
            programmaticRef.current = { top: nextTop, until: Date.now() + 150 };
            root.scrollTop = nextTop;
            saveProcessScrollState(sessionKeyRef.current, processKey, {
              scrollTop: nextTop,
              atBottom: maxScroll - nextTop < PROCESS_BOTTOM_THRESHOLD_PX,
              followTail: false,
              anchorKey: anchor.key,
              anchorOffset: anchor.offset,
            });
          }
        }
      }
    });
    observer.observe(root);
    observer.observe(content);
    return () => observer.disconnect();
  }, [open, processKey]);

  return (
    <div className="flex min-w-0 flex-col items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setManualOpen(!open)}
        className="-ml-2 inline-flex items-center gap-1 rounded-[8px] px-2 py-1 text-left text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        {open ? <IconChevronDown size={13} className="opacity-70" /> : <IconChevronRight size={13} className="opacity-70" />}
        <span>{processSummary(part.tools, part.thoughts)}</span>
      </button>
      {open && (
        <div
          ref={scrollRef}
          role="region"
          aria-label={msg("阶段执行详情")}
          tabIndex={0}
          onWheel={(event) => {
            programmaticRef.current = null;
            if (event.deltaY < 0) followTailRef.current = false;
          }}
          onPointerDown={() => {
            programmaticRef.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home") {
              followTailRef.current = false;
            }
            programmaticRef.current = null;
          }}
          onScroll={(event) => {
            const el = event.currentTarget;
            if (!positionedRef.current || el.clientHeight <= 0) return;
            const prog = programmaticRef.current;
            if (prog && Date.now() < prog.until && Math.abs(el.scrollTop - prog.top) < 2) {
              return;
            }
            programmaticRef.current = null;
            const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
            followTailRef.current =
              liveRef.current &&
              maxScroll > 1 &&
              maxScroll - el.scrollTop < PROCESS_BOTTOM_THRESHOLD_PX;
            persistScroll(el);
          }}
          className="ml-1.5 mt-1.5 max-h-[min(320px,40vh)] w-[calc(100%-0.375rem)] min-w-0 overflow-y-auto border-l border-line pl-3 pr-2 [overflow-anchor:none] focus-visible:outline focus-visible:outline-1 focus-visible:outline-line-strong"
        >
          <div ref={contentRef} className="flex w-full min-w-0 flex-col gap-1 [&>*]:shrink-0">
            {part.steps.map((step, idx) => {
              if (step.block.kind === "tool") {
                const stepKey = `${step.itemId}-tool-${step.block.id}`;
                return (
                  <div key={stepKey} data-process-step-key={stepKey} className="min-w-0">
                    <ToolRow tool={step.block} tabId={tabId} />
                  </div>
                );
              }
              if (step.block.kind === "thinking") {
                const stepKey = `${step.itemId}-think-${idx}`;
                return (
                  <EmbeddedThinkingStep
                    key={stepKey}
                    stepKey={stepKey}
                    block={step.block}
                    caret={step.isStreamLive}
                    ready={positioned}
                  />
                );
              }
              return null;
            })}
          </div>
        </div>
      )}
    </div>
  );
});

export function ProcessTimeline({
  steps,
  tabId,
  sessionKey,
  live,
  subagents,
  onInspectSubagent,
}: {
  steps: readonly ProcessStep[];
  tabId: string;
  sessionKey?: string;
  live: boolean;
  subagents?: Record<string, SubagentRecord>;
  onInspectSubagent?: (subagentId: string) => void;
}) {
  const parts = useMemo(() => processParts(steps), [steps]);
  const renderParts = useMemo(
    () => coalesceTimelineParts(parts, subagents),
    [parts, subagents],
  );
  const resolvedSessionKey = sessionKey ?? tabId;
  return (
    <div className="mb-3 mt-1.5 flex min-w-0 flex-col gap-2.5">
      {renderParts.map((part, idx) => {
        if (part.kind === "text") {
          return (
            <div
              key={`${part.step.itemId}-text-${part.start}`}
              data-message-part={part.step.itemId}
              className={`min-w-0 text-ui leading-[1.6] text-ink/85 [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.6] [&_.prose-chat_p]:my-1 ${
                part.step.isStreamLive ? "streaming-caret" : ""
              }`}
            >
              <Markdown text={part.step.block.text} streaming={part.step.isStreamLive} />
            </div>
          );
        }
        if (part.kind === "external_subagent") {
          return (
            <SubagentActivityCard
              key={`${part.subagentId}-${part.start}`}
              subagentId={part.subagentId}
              steps={part.steps}
              record={subagents?.[part.subagentId]}
              tabId={tabId}
              onInspect={onInspectSubagent}
            />
          );
        }
        if (part.kind === "internal_subagent_cluster") {
          if (part.items.length === 1) {
            const single = part.items[0];
            return (
              <SubagentActivityCard
                key={`${single.subagentId}-${part.start}`}
                subagentId={single.subagentId}
                steps={single.steps}
                record={subagents?.[single.subagentId]}
                tabId={tabId}
                onInspect={onInspectSubagent}
              />
            );
          }
          return (
            <SubagentParallelCluster
              key={`cluster-${part.start}-${part.items.map((i) => i.subagentId).join("-")}`}
              items={part.items}
              subagents={subagents}
              tabId={tabId}
              onInspect={onInspectSubagent}
            />
          );
        }
        const processKey = `${part.steps[0].itemId}:${part.start}`;
        return (
          <ProcessDetails
            key={processKey}
            part={part}
            tabId={tabId}
            sessionKey={resolvedSessionKey}
            processKey={processKey}
            defaultOpen={live && idx === renderParts.length - 1}
            live={live}
          />
        );
      })}
    </div>
  );
}
