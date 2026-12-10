import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useApp, type TabState } from "../app-store";
import { attachmentDisplayLabel, segmentsToPlainText, type AttachmentItem } from "../chat/composer-model";
import { INTERRUPTED_TURN_LABEL } from "../chat/reducer";
import { groupChatItems, type AssistantTurnGroup, type ProcessStep } from "../chat/turn-groups";
import type { Block, Item, UserImage } from "../chat/types";
import { formatSeconds, formatTokens } from "../format";
import {
  matchTurnForAssistantGroup,
  resolveSessionKey,
  useReviewStore,
  type TurnRecord,
} from "../review/store";
import {
  IconArrowDown,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconFork,
  IconImage,
  IconTerminal,
  IconUndo,
  IconVideo,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { Markdown, MarkdownNavigationProvider } from "./Markdown";
import { ToolRow } from "./ToolRow";
import { extractChangedFiles } from "./ChangesDrawer";
import { ChatChangesCard } from "./ChatChangesCard";
import { useNow } from "./use-now";

const BOTTOM_THRESHOLD_PX = 80;
const EMPTY_TURNS: TurnRecord[] = [];
const tabScrollMemory = new Map<string, { scrollTop: number; atBottom: boolean }>();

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

function CopyButton({ text, title = "复制" }: { text: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void navigator.clipboard.writeText(text);
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1400);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? "已复制" : title}
      aria-label={title}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
    >
      {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
      {copied && <span className="text-ok">已复制</span>}
    </button>
  );
}

function AttachmentIcon({ kind }: { kind: AttachmentItem["kind"] }) {
  if (kind === "video") return <IconVideo size={13} className="text-muted" />;
  if (kind === "image") return <IconImage size={13} className="text-muted" />;
  return <IconFile size={13} className="text-muted" />;
}

interface TurnActivity {
  label: string;
  tone: "active" | "waiting";
}

function toolActivityLabel(name: string): string {
  if (name === "Read") return "正在读取文件";
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") {
    return "正在编辑文件";
  }
  if (name === "Grep" || name === "Glob") return "正在搜索代码";
  if (name === "Bash") return "正在执行命令";
  if (name === "Agent" || name === "Task") return "正在运行子任务";
  if (name === "WebFetch" || name === "WebSearch") return "正在检索网络";
  return `正在调用工具 · ${name}`;
}

function resolveTurnActivity(tab: TabState, turnItems: Item[]): TurnActivity | null {
  const { status, init, pending, sessionId } = tab.chat;
  if (status !== "starting" && status !== "running") {
    if (tab.injectedPrompts.length > 0) {
      return { label: "正在思考", tone: "active" };
    }
    return null;
  }

  const assistantItems = turnItems.filter(
    (it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant",
  );

  if (status === "starting" || (!init && assistantItems.length === 0)) {
    return {
      label: sessionId ? "正在恢复会话" : "正在创建聊天",
      tone: "active",
    };
  }

  if (pending.length > 0) {
    const req = pending[0];
    if (req.toolName === "AskUserQuestion") {
      return { label: "等待你的回答", tone: "waiting" };
    }
    if (req.toolName === "ExitPlanMode") {
      return { label: "等待批准计划", tone: "waiting" };
    }
    return { label: `等待确认 · ${req.toolName}`, tone: "waiting" };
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
    if (block.kind === "tool" && (block.status === "streaming" || block.status === "running")) {
      return { label: toolActivityLabel(block.name), tone: "active" };
    }
  }

  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    const block = allBlocks[i];
    if (block.kind === "thinking" && !block.done) {
      return { label: "正在思考", tone: "active" };
    }
  }

  const latest = allBlocks[allBlocks.length - 1];
  if (latest && latest.kind === "text" && latest.text.length > 0) {
    return { label: "正在回复", tone: "active" };
  }

  const hasAnyTool = allBlocks.some((block) => block.kind === "tool");
  return {
    label: hasAnyTool ? "正在工作" : "正在思考",
    tone: "active",
  };
}

function formatTurnElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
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
      className="flex items-center gap-1.5 font-mono text-[12px] leading-none tracking-[0.01em]"
    >
      <span
        aria-hidden="true"
        className={`turn-glyph text-[11px] ${isWaiting ? "text-warn" : "text-muted"}`}
      >
        ✦
      </span>
      <span className={isWaiting ? "font-medium text-warn" : "status-shimmer font-medium"}>
        {activity.label}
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
    <span aria-live="polite" className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-none tracking-[0.01em]">
      <span
        aria-hidden="true"
        className={`turn-glyph text-[11px] ${isWaiting ? "text-warn" : "text-muted"}`}
      >
        ✦
      </span>
      <span className={isWaiting ? "font-medium text-warn" : "status-shimmer font-medium"}>
        {activity.label}
      </span>
      <span className="text-subtle">· {elapsed}</span>
    </span>
  );
}

const HELM_SPOKE_ANGLES = [0, 60, 120, 180, 240, 300] as const;

function greetingForHour(hour: number): string {
  if (hour >= 5 && hour <= 11) return "早上好，接下来想做什么？";
  if (hour >= 12 && hour <= 17) return "下午好，接下来想做什么？";
  if (hour >= 18 && hour <= 22) return "晚上好，接下来想做什么？";
  return "夜深了，接下来想做什么？";
}

function HelmMark() {
  const gradId = useId();
  const fill = `url(#${gradId})`;

  return (
    <svg
      width={56}
      height={56}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="text-ink"
    >
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x1="32"
          y1="4"
          x2="32"
          y2="60"
        >
          <stop offset="0%" stopColor="currentColor" stopOpacity={0.34} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={0.07} />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="18" stroke={fill} strokeWidth="4.6" />
      <circle cx="32" cy="32" r="6.2" fill={fill} />
      {HELM_SPOKE_ANGLES.map((deg) => (
        <g key={deg} transform={`rotate(${deg} 32 32)`}>
          <rect x="29.8" y="16" width="4.4" height="10.2" fill={fill} />
          <rect x="29.8" y="4.2" width="4.4" height="7.8" rx="1.4" fill={fill} />
        </g>
      ))}
    </svg>
  );
}

export function MessageList({ tab }: { tab: TabState }) {
  const items = tab.chat.items;
  const isEmpty = items.length === 0 && !tab.startingPrompt && tab.chat.status !== "starting";
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState<boolean>(
    () => tabScrollMemory.get(tab.id)?.atBottom ?? true,
  );
  const programmaticScrollUntilRef = useRef<number>(0);
  const [highlightedAnchor, setHighlightedAnchor] = useState<{
    itemId: string | null;
    turnIndex: number | null;
    key: number;
  } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabRunning =
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.injectedPrompts.length > 0;

  const sessionKey = resolveSessionKey(tab);
  const sessionTurns = useReviewStore((state) => state.turnsBySession[sessionKey]) ?? EMPTY_TURNS;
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
    () => items.reduce((count, item) => (item.kind === "user" ? count + 1 : count), 0),
    [items],
  );

  const anchorUserTs = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind === "user" && typeof item.timestamp === "number") {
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

  const entriesWithMeta = useMemo(() => {
    let currentTurnIndex = -1;
    let currentUserItem: Extract<Item, { kind: "user" }> | null = null;
    return displayEntries.map((entry) => {
      if (entry.kind === "user") {
        currentTurnIndex += 1;
        currentUserItem = entry.item;
        return {
          entry,
          turnIndex: currentTurnIndex,
          userItemId: entry.item.id,
          turnRecord: null as TurnRecord | null,
        };
      }
      if (entry.kind === "notice") {
        return {
          entry,
          turnIndex: null as number | null,
          userItemId: null as string | null,
          turnRecord: null as TurnRecord | null,
        };
      }
      const turnIndex = currentTurnIndex >= 0 ? currentTurnIndex : null;
      const userItemId = currentUserItem?.id ?? null;
      const promptText = currentUserItem?.text ?? null;
      const turnRecord = matchTurnForAssistantGroup(sessionTurns, {
        userItemId,
        turnIndex,
        promptText,
      });
      return {
        entry,
        turnIndex,
        userItemId,
        turnRecord,
      };
    });
  }, [displayEntries, sessionTurns]);

  const lastCompletedTurnId = useMemo(() => {
    if (tabRunning || displayEntries.length === 0) return null;
    const last = displayEntries[displayEntries.length - 1];
    if (
      last.kind === "assistant_turn" &&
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

  const captureReadingPosition = useCallback(
    (anchorItemId?: string, label?: string) => {
      const el = scrollRef.current;
      const scrollTop = el ? Math.round(el.scrollTop) : (tabScrollMemory.get(tab.id)?.scrollTop ?? 0);
      const panel = useApp.getState().rightPanels[tab.id];
      useApp.getState().saveReadingPosition({
        tabId: tab.id,
        scrollTop,
        anchorItemId: anchorItemId ?? null,
        wasFullscreen: panel?.fullscreen === true,
        label,
      });
    },
    [tab.id],
  );

  const markdownNavValue = useMemo(
    () => ({
      tabId: tab.id,
      onBeforeOpenWorkbench: captureReadingPosition,
    }),
    [captureReadingPosition, tab.id],
  );

  // Auto-follow bottom only when pinned to bottom and no explicit scroll request is pending.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !atBottom || el.clientHeight <= 0) return;
    if (Date.now() < programmaticScrollUntilRef.current) return;
    if (useApp.getState().chatScrollRequest?.tabId === tab.id) return;
    el.scrollTop = el.scrollHeight;
  }, [items, tab.id, tab.startingPrompt, turnActivity?.label, atBottom]);

  // Restore saved scroll position when switching tabs without snapping back to bottom.
  useEffect(() => {
    const pending = useApp.getState().chatScrollRequest;
    if (pending && pending.tabId === tab.id) return;

    const saved = tabScrollMemory.get(tab.id);
    if (saved && !saved.atBottom) {
      setAtBottom(false);
      const raf = requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (!el || el.clientHeight <= 0) return;
        programmaticScrollUntilRef.current = Date.now() + 200;
        el.scrollTop = saved.scrollTop;
      });
      return () => cancelAnimationFrame(raf);
    }

    setAtBottom(true);
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || el.clientHeight <= 0) return;
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [tab.id]);

  // Handle reading-position return (顺位 5) and provenance turn jump (顺位 4).
  useEffect(() => {
    if (!chatScrollRequest || chatScrollRequest.tabId !== tab.id) return;

    const req = chatScrollRequest;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;

      let targetTop: number | null = null;
      let matchedEl: HTMLElement | null = null;

      if (typeof req.scrollTop === "number" && Number.isFinite(req.scrollTop) && !req.highlight) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        targetTop = Math.max(0, Math.min(req.scrollTop, maxTop));
      } else {
        if (req.anchorItemId) {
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
          const elRect = el.getBoundingClientRect();
          const targetRect = matchedEl.getBoundingClientRect();
          const rawTop = targetRect.top - elRect.top + el.scrollTop - 28;
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          targetTop = Math.max(0, Math.min(rawTop, maxTop));
        } else if (typeof req.scrollTop === "number" && Number.isFinite(req.scrollTop)) {
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          targetTop = Math.max(0, Math.min(req.scrollTop, maxTop));
        }
      }

      if (targetTop !== null) {
        const targetAtBottom = el.scrollHeight - targetTop - el.clientHeight < BOTTOM_THRESHOLD_PX;
        programmaticScrollUntilRef.current = Date.now() + 700;
        setAtBottom(targetAtBottom);
        tabScrollMemory.set(tab.id, { scrollTop: targetTop, atBottom: targetAtBottom });
        el.scrollTo({ top: targetTop, behavior: "smooth" });
      }

      if (req.highlight) {
        const matchedItemId = matchedEl?.getAttribute("data-chat-item-id") ?? null;
        setHighlightedAnchor({
          itemId: matchedItemId ?? req.anchorItemId ?? null,
          turnIndex: typeof req.turnIndex === "number" ? req.turnIndex : null,
          key: req.seq,
        });
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedAnchor((curr) => (curr?.key === req.seq ? null : curr));
        }, 1900);
      }

      useApp.getState().clearChatScrollRequest(req.seq);
    });

    return () => cancelAnimationFrame(raf);
  }, [chatScrollRequest, tab.id, displayEntries.length]);

  const forkingTarget = useApp((state) => state.forkingTabs[tab.id] ?? null);
  const recallingItemId = useApp((state) => state.recallingTabs[tab.id] ?? null);

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) {
      programmaticScrollUntilRef.current = 0;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      tabScrollMemory.set(tab.id, { scrollTop: el.scrollHeight, atBottom: true });
    }
    setAtBottom(true);
  };

  return (
    <MarkdownNavigationProvider value={markdownNavValue}>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onWheel={() => {
            programmaticScrollUntilRef.current = 0;
          }}
          onPointerDown={() => {
            programmaticScrollUntilRef.current = 0;
          }}
          onScroll={(event) => {
            const el = event.currentTarget;
            if (el.clientHeight <= 0) return;
            if (Date.now() < programmaticScrollUntilRef.current) return;
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD_PX;
            tabScrollMemory.set(tab.id, { scrollTop: el.scrollTop, atBottom: nearBottom });
            setAtBottom(nearBottom);
          }}
          className="h-full overflow-y-auto"
        >
          {isEmpty ? (
            <div className="flex min-h-full flex-col items-center justify-center px-6 pb-12 select-none">
              <HelmMark />
              <h1 className="mt-6 text-center text-[24px] font-medium tracking-[-0.02em] text-ink/90 sm:text-[26px]">
                {greetingForHour(new Date().getHours())}
              </h1>
            </div>
          ) : (
            <div className="mx-auto flex w-full min-w-0 max-w-[780px] flex-col gap-6 px-6 py-6">
              {entriesWithMeta.map(({ entry, turnIndex, turnRecord }) => {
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
                      tabRunning={tabRunning}
                      allowRecall={tab.harness === "claude"}
                      recallingItemId={recallingItemId}
                    />
                  );
                }
                if (entry.kind === "notice") {
                  return <NoticeItemView key={entry.item.id} item={entry.item} />;
                }
                const isHighlighted = Boolean(
                  highlightedAnchor &&
                    ((highlightedAnchor.itemId && highlightedAnchor.itemId === entry.id) ||
                      (highlightedAnchor.turnIndex !== null && highlightedAnchor.turnIndex === turnIndex)),
                );
                return (
                  <AssistantTurnGroupView
                    key={entry.id}
                    group={entry}
                    turnIndex={turnIndex}
                    turnRecord={turnRecord}
                    highlighted={isHighlighted}
                    onCaptureReadingPosition={captureReadingPosition}
                    tabId={tab.id}
                    cwd={tab.cwd}
                    allowFork={tab.harness === "claude" || entry.id === lastForkTurnId}
                    acpFork={tab.harness === "antigravity"}
                    forkDisabled={tabRunning || !tab.chat.sessionId}
                    forkingTarget={forkingTarget}
                    isLatestCompletedTurn={entry.id === lastCompletedTurnId}
                    turnActivity={entry.isLive ? turnActivity : null}
                    turnStartedAt={turnStartedAt}
                  />
                );
              })}
              {tab.startingPrompt && (
                <div className="flex min-w-0 flex-col items-end gap-1.5">
                  <div className="min-w-0 max-w-[82%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] border border-line bg-user-bubble px-4 py-2.5 text-[14.5px] leading-[1.6] text-user-bubble-ink">
                    {tab.startingPrompt}
                  </div>
                </div>
              )}
              {turnActivity && !hasLiveAssistantTurn && (
                <TurnActivityHeader activity={turnActivity} startedAt={turnStartedAt} />
              )}
            </div>
          )}
        </div>

        {!atBottom && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="popover-panel absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconArrowDown size={13} />
            <span>最新消息</span>
          </button>
        )}
      </div>
    </MarkdownNavigationProvider>
  );
}

function UserImageLightbox({
  images,
  index,
  onChangeIndex,
  onClose,
}: {
  images: UserImage[];
  index: number;
  onChangeIndex: (next: number) => void;
  onClose: () => void;
}) {
  const current = images[index];

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault();
        onChangeIndex((index - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault();
        onChangeIndex((index + 1) % images.length);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [images.length, index, onChangeIndex, onClose]);

  if (!current) return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6 backdrop-blur-[2px]"
    >
      <div className="fixed right-4 top-4 z-10 flex items-center gap-2">
        {images.length > 1 && (
          <span className="rounded-full bg-black/50 px-2.5 py-1 font-mono text-[12px] text-white/90">
            {index + 1} / {images.length}
          </span>
        )}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          title="关闭预览"
          aria-label="关闭预览"
          className="flex h-8 w-8 items-center justify-center rounded-lg text-white/80 transition-colors hover:bg-white/15 hover:text-white"
        >
          <IconX size={18} />
        </button>
      </div>

      {images.length > 1 && (
        <>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex((index - 1 + images.length) % images.length);
            }}
            title="上一张"
            aria-label="上一张"
            className="fixed left-4 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={20} className="rotate-180" />
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex((index + 1) % images.length);
            }}
            title="下一张"
            aria-label="下一张"
            className="fixed right-4 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={20} />
          </button>
        </>
      )}

      <img
        src={`data:${current.mediaType};base64,${current.data}`}
        alt=""
        onClick={(event) => event.stopPropagation()}
        className="max-h-[86vh] max-w-[90vw] rounded-[12px] object-contain shadow-2xl"
      />
    </div>,
    document.body,
  );
}

const UserItemView = memo(function UserItemView({
  item,
  turnIndex,
  highlighted,
  tabId,
  tabRunning,
  allowRecall,
  recallingItemId,
}: {
  item: Extract<Item, { kind: "user" }>;
  turnIndex: number | null;
  highlighted: boolean;
  tabId: string;
  tabRunning: boolean;
  allowRecall: boolean;
  recallingItemId: string | null;
}) {
  const { recallMessage } = useApp.getState();
  const [previewImageIndex, setPreviewImageIndex] = useState<number | null>(null);
  const isThisRecalling = recallingItemId === item.id;
  const isAnyRecalling = recallingItemId !== null;
  const imageIds = new Set(item.images.map((img) => img.id));
  const pillAttachments = (item.attachments ?? []).filter(
    (att) => !(att.kind === "image" && (imageIds.has(att.id) || (att.mediaType && att.data))),
  );
  const hasSegments = Boolean(item.segments && item.segments.length > 0);
  const copyText = item.text || (item.segments ? segmentsToPlainText(item.segments) : "");
  const timeLabel = formatClockTime(item.timestamp);

  return (
    <div
      data-chat-item-id={item.id}
      data-chat-turn-index={turnIndex !== null ? String(turnIndex) : undefined}
      className={`group flex min-w-0 flex-col items-end gap-1.5 ${highlighted ? "chat-turn-highlight" : ""}`}
    >
      {(item.images.length > 0 || pillAttachments.length > 0) && (
        <div className="flex max-w-[82%] flex-wrap justify-end gap-2">
          {item.images.map((image, idx) => (
            <img
              key={image.id}
              src={`data:${image.mediaType};base64,${image.data}`}
              alt=""
              title="双击查看大图"
              onDoubleClick={() => setPreviewImageIndex(idx)}
              className="max-h-40 max-w-[240px] cursor-zoom-in rounded-[12px] border border-line object-cover transition-opacity hover:opacity-95"
            />
          ))}
          {pillAttachments.map((att) => (
            <span
              key={att.id}
              title={att.path ?? att.name}
              className="inline-flex max-w-full items-center gap-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-1 text-[12px] text-muted"
            >
              <AttachmentIcon kind={att.kind} />
              <span className="max-w-[220px] truncate">{attachmentDisplayLabel(att)}</span>
            </span>
          ))}
        </div>
      )}

      {(hasSegments || item.text) && (
        <div className="min-w-0 max-w-[82%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] border border-line bg-user-bubble px-4 py-2.5 text-[14.5px] leading-[1.6] text-user-bubble-ink">
          {hasSegments
            ? item.segments!.map((seg, idx) =>
                seg.type === "text" ? (
                  <span key={idx}>{seg.text}</span>
                ) : (
                  <span key={idx} className="mention-chip" title={seg.path ?? seg.label}>
                    @{seg.label}
                  </span>
                ),
              )
            : item.text}
        </div>
      )}

      {previewImageIndex !== null && (
        <UserImageLightbox
          images={item.images}
          index={previewImageIndex}
          onChangeIndex={setPreviewImageIndex}
          onClose={() => setPreviewImageIndex(null)}
        />
      )}

      <div
        className={`flex items-center gap-1 text-[11.5px] text-muted transition-opacity ${
          isThisRecalling
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
        }`}
      >
        {timeLabel && <span className="px-1 font-mono text-[11px] text-subtle">{timeLabel}</span>}
        {copyText && <CopyButton text={copyText} title="复制" />}
        {allowRecall && <button
          type="button"
          disabled={tabRunning || isAnyRecalling}
          aria-busy={isThisRecalling}
          onClick={() => void recallMessage(tabId, item.id)}
          title={tabRunning ? "运行中不可撤回，请先停止" : "撤回消息"}
          aria-label="撤回消息"
          className={`inline-flex items-center justify-center rounded-md px-1.5 py-1 text-[11.5px] transition-colors ${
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
}: {
  item: Extract<Item, { kind: "notice" }>;
}) {
  if (item.divider) {
    return (
      <div className="my-1 flex items-center gap-3">
        <div className="h-px flex-1 bg-line" />
        <span className="shrink-0 rounded-full border border-line bg-surface px-3 py-0.5 text-[11.5px] font-medium text-muted">
          {item.text || "上下文已压缩"}
        </span>
        <div className="h-px flex-1 bg-line" />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div
        className={`min-w-0 [overflow-wrap:anywhere] text-[13px] leading-[1.6] ${
          item.level === "error" ? "text-danger" : item.level === "warn" ? "text-warn" : "text-muted"
        }`}
      >
        {item.text}
      </div>
      {item.detail && (
        <details className="group/err rounded-[10px] border border-line bg-surface/60">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-1.5 font-mono text-[11.5px] text-muted transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
            <IconChevronRight
              size={13}
              className="shrink-0 transition-transform group-open/err:rotate-90"
            />
            <IconTerminal size={12.5} className="shrink-0" />
            <span>查看终端错误输出</span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-line/70 bg-surface-2 p-2.5 font-mono text-[11.5px] leading-[1.55] text-muted select-text whitespace-pre-wrap break-all">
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
    group.toolCount > 0 ||
    group.processSteps.some((step) => step.block.kind === "text")
  );
}

function formatSingleThinkingLabel(
  block: Extract<Block, { kind: "thinking" }>,
  group: AssistantTurnGroup,
): string {
  if (block.durationMs !== undefined) {
    return `已思考 · ${formatSeconds(block.durationMs)}`;
  }
  if (group.turnEnd && !group.turnEnd.isError && !group.turnEnd.interrupted && group.turnEnd.durationMs > 0) {
    return `已思考 · ${formatSeconds(group.turnEnd.durationMs)}`;
  }
  return "已思考";
}

function formatCompletedTurnLabel(group: AssistantTurnGroup): string {
  if (group.turnEnd && !group.turnEnd.isError && !group.turnEnd.interrupted) {
    return group.toolCount > 0
      ? `用时 ${formatSeconds(group.turnEnd.durationMs)} · ${group.toolCount} 次调用`
      : `用时 ${formatSeconds(group.turnEnd.durationMs)}`;
  }
  if (group.thinkingDurationMs > 0) {
    return group.toolCount > 0
      ? `已思考 ${formatSeconds(group.thinkingDurationMs)} · ${group.toolCount} 次调用`
      : `已思考 · ${formatSeconds(group.thinkingDurationMs)}`;
  }
  if (group.toolCount > 0) {
    return `已执行 ${group.toolCount} 个步骤`;
  }
  return "思考过程";
}

const AssistantTurnGroupView = memo(function AssistantTurnGroupView({
  group,
  turnIndex,
  turnRecord,
  highlighted,
  onCaptureReadingPosition,
  tabId,
  cwd,
  allowFork,
  acpFork,
  forkDisabled,
  forkingTarget,
  isLatestCompletedTurn,
  turnActivity,
  turnStartedAt,
}: {
  group: AssistantTurnGroup;
  turnIndex: number | null;
  turnRecord: TurnRecord | null;
  highlighted: boolean;
  onCaptureReadingPosition: (anchorItemId?: string, label?: string) => void;
  tabId: string;
  cwd: string;
  allowFork: boolean;
  acpFork: boolean;
  forkDisabled: boolean;
  forkingTarget: string | null;
  isLatestCompletedTurn: boolean;
  turnActivity: TurnActivity | null;
  turnStartedAt: number;
}) {
  const { forkFromMessage, forkAcpSession } = useApp.getState();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const isAnyForking = forkingTarget !== null;
  const isThisForking = acpFork
    ? isAnyForking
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

  const turnChangedFiles = useMemo(
    () => extractChangedFiles(group.assistants, cwd),
    [group.assistants, cwd],
  );

  const isInterrupted = group.isInterrupted;
  const timeLabel = formatAssistantTimestamp(group.lastAssistant?.timestamp);
  const tokenTotal =
    group.turnEnd && !group.turnEnd.isError && !isInterrupted
      ? group.turnEnd.inputTokens + group.turnEnd.cacheTokens + group.turnEnd.outputTokens
      : null;
  const errorText =
    !isInterrupted && group.turnEnd?.isError ? group.turnEnd.text || "本轮出错" : null;
  const substantive = hasSubstantiveOutput(group);
  const showFooter =
    !group.isLive &&
    (Boolean(errorText) || (group.lastAssistant !== null && (!isInterrupted || substantive)) || (acpFork && allowFork));
  const isEmptySilentTurn =
    !group.isLive &&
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

  return (
    <div
      data-chat-item-id={group.id}
      data-chat-turn-index={turnIndex !== null ? String(turnIndex) : undefined}
      className={`group flex min-w-0 flex-col ${highlighted ? "chat-turn-highlight" : ""}`}
    >
      {showProcessHeader && (
        group.isLive ? (
          <button
            type="button"
            disabled={!canToggleLive}
            onClick={() => {
              if (canToggleLive) setManualOpen(!processOpen);
            }}
            className={`-ml-2 mb-1.5 inline-flex items-center gap-1.5 self-start rounded-[8px] px-2 py-1 text-[12.5px] transition-colors ${
              canToggleLive ? "cursor-pointer hover:bg-hover" : "cursor-default"
            }`}
          >
            {turnActivity ? (
              <TurnActivityInline activity={turnActivity} startedAt={turnStartedAt} />
            ) : (
              <span className="status-shimmer font-medium text-muted">正在思考</span>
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
            onClick={() => setManualOpen(!processOpen)}
            className="-ml-2 inline-flex items-center gap-1.5 self-start rounded-[8px] px-2 py-1 text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink"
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

      {showingProcessBody && (
        singleThinkingStep ? (
          <div className="mb-3 flex flex-col">
            <ThinkingBody block={singleThinkingStep.block} caret={singleThinkingStep.isStreamLive} />
          </div>
        ) : (
          <div className="mt-1.5 mb-3 flex flex-col">
            {group.processSteps.map((step, idx) => {
              const prev = idx > 0 ? group.processSteps[idx - 1] : null;
              const spacingClass =
                idx === 0
                  ? ""
                  : prev?.block.kind === "tool" && step.block.kind === "tool"
                    ? "mt-0.5"
                    : "mt-2.5";

              if (step.block.kind === "tool") {
                return (
                  <div key={`${step.itemId}-tool-${step.block.id}`} className={spacingClass}>
                    <ToolRow tool={step.block} tabId={tabId} />
                  </div>
                );
              }
              if (step.block.kind === "thinking") {
                return (
                  <div key={`${step.itemId}-think-${idx}`} className={spacingClass}>
                    <Thinking block={step.block} caret={step.isStreamLive} />
                  </div>
                );
              }
              if (step.block.kind === "text") {
                return (
                  <div
                    key={`${step.itemId}-text-${idx}`}
                    className={`${spacingClass} min-w-0 text-[13.5px] leading-[1.6] text-ink/85 [&_.prose-chat]:text-[13.5px] [&_.prose-chat]:leading-[1.6] [&_.prose-chat_p]:my-1 ${
                      step.isStreamLive ? "streaming-caret" : ""
                    }`}
                  >
                    <Markdown text={step.block.text} anchorItemId={group.id} />
                  </div>
                );
              }
              return null;
            })}
          </div>
        )
      )}

      {group.finalTextBlocks.length > 0 && (
        <div className={`flex min-w-0 flex-col gap-3 ${showProcessHeader ? "mt-1.5" : ""}`}>
          {group.finalTextBlocks.map((step, idx) => (
            <div
              key={`${step.itemId}-final-${idx}`}
              className={`min-w-0 ${step.isStreamLive ? "streaming-caret" : ""}`}
            >
              <Markdown text={step.block.text} anchorItemId={group.id} />
            </div>
          ))}
        </div>
      )}

      {isInterrupted && (
        <div
          className={`select-text text-[14.5px] leading-[1.6] text-muted ${
            group.finalTextBlocks.length > 0
              ? "mt-2.5"
              : showProcessHeader && !showingProcessBody
                ? "mt-1.5"
                : ""
          }`}
        >
          {INTERRUPTED_TURN_LABEL}
        </div>
      )}

      {isEmptySilentTurn && (
        <div className="select-text text-[13px] leading-[1.6] text-subtle">
          未收到模型输出
        </div>
      )}

      {(turnChangedFiles.length > 0 || (turnRecord?.files.length ?? 0) > 0) && (
        <ChatChangesCard
          files={turnChangedFiles}
          tabId={tabId}
          turnRecord={turnRecord}
          onBeforeJump={() =>
            onCaptureReadingPosition(
              group.id,
              turnIndex !== null ? `第 ${turnIndex + 1} 轮改动` : "文件改动",
            )
          }
        />
      )}

      {showFooter && (
        <div
          className={`mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted transition-opacity ${
            isLatestCompletedTurn || Boolean(errorText) || (acpFork && allowFork) || isThisForking
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
          }`}
        >
          {copyText && <CopyButton text={copyText} title="复制回复" />}
          {allowFork && (acpFork || group.lastAssistant) && (
            <button
              type="button"
              onClick={() => void (acpFork ? forkAcpSession(tabId) : forkFromMessage(tabId, group.lastAssistant!.id))}
              disabled={(acpFork && forkDisabled) || isAnyForking}
              aria-busy={isThisForking}
              title={acpFork ? "从会话末尾分叉" : "从此处分叉"}
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] transition-colors ${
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
              <span>分叉</span>
            </button>
          )}
          {timeLabel && <span className="px-1 font-mono text-[11px] text-subtle">{timeLabel}</span>}
          {tokenTotal !== null && (
            <span className="px-1 font-mono text-[11px] text-subtle">
              {formatTokens(tokenTotal)} tokens
            </span>
          )}
          {errorText && <span className="px-1 font-mono text-[11.5px] text-danger">{errorText}</span>}
        </div>
      )}
    </div>
  );
});

const ThinkingBody = memo(function ThinkingBody({
  block,
  caret,
}: {
  block: Extract<Block, { kind: "thinking" }>;
  caret: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    if (block.done || !pinnedRef.current) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [block.text, block.done]);

  return (
    <div
      ref={bodyRef}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className={`mt-1.5 ml-1 w-full min-w-0 select-text whitespace-pre-wrap [overflow-wrap:anywhere] border-l border-line/70 pl-3 text-[13px] leading-[1.65] text-muted ${
        !block.done ? "max-h-[220px] overflow-y-auto pr-1" : ""
      } ${caret && !block.done ? "streaming-caret" : ""}`}
    >
      {block.text || "（无可见思考内容）"}
    </div>
  );
});

const Thinking = memo(function Thinking({
  block,
  caret,
}: {
  block: Extract<Block, { kind: "thinking" }>;
  caret: boolean;
}) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? !block.done;
  const showBody = open && (block.text.length > 0 || block.done);

  return (
    <div className="flex flex-col items-start">
      <button
        type="button"
        onClick={() => setManualOpen(!open)}
        className="-ml-2 inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-left text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        <span className={!block.done ? "status-shimmer font-medium" : undefined}>
          {block.done ? "已思考" : "思考中"}
          {block.done ? (
            block.durationMs !== undefined ? (
              ` · ${formatSeconds(block.durationMs)}`
            ) : (
              ""
            )
          ) : (
            <LiveElapsed startedAt={block.startedAt} />
          )}
        </span>
        {showBody ? (
          <IconChevronDown size={13} className="opacity-70" />
        ) : (
          <IconChevronRight size={13} className="opacity-70" />
        )}
      </button>
      {showBody && <ThinkingBody block={block} caret={caret} />}
    </div>
  );
});

function LiveElapsed({ startedAt }: { startedAt: number }) {
  const now = useNow(1000);
  return <>{` · ${formatSeconds(Math.max(0, now - startedAt))}`}</>;
}
