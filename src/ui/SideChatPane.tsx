import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { canLaunchTab, tabUnavailableReason, sideChatOptions, useApp, type SideChatThread, type TabState } from "../app-store";
import { harnessLabel, hasCapability } from "../harness";
import { collectPromptHistory, stepPromptHistory } from "../chat/input-history";
import { INTERRUPTED_TURN_LABEL, isInterruptedUserText } from "../chat/reducer";
import type { Block, Item } from "../chat/types";
import { formatSeconds } from "../format";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconMaximize,
  IconMinimize,
  IconPanelRight,
  IconPlus,
  IconRefresh,
  IconSend,
  IconSideChat,
  IconSidebar,
  IconStop,
  IconX,
} from "./Icons";
import { Markdown } from "./Markdown";
import { BackgroundTasks, TaskNotice } from "./BackgroundTasks";
import { AgentQuestionDock } from "./PermissionDock";
import { ComposerWeather } from "./ComposerWeather";
import { formatEffortLabel, UnifiedModelEffortPill } from "./ModelEffortPill";

function hasVisibleAssistantOutput(item: Extract<Item, { kind: "assistant" }>): boolean {
  return item.blocks.some(
    (block) =>
      (block.kind === "thinking" && (!block.done || block.text.length > 0)) ||
      (block.kind === "text" && block.text.length > 0),
  );
}

function turnHasAssistantBefore(items: Item[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = items[i];
    if (prev.kind === "assistant" && hasVisibleAssistantOutput(prev)) return true;
    if (prev.kind === "user" || prev.kind === "turn_end") return false;
  }
  return false;
}

function currentTurnHasAssistantOutput(items: Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "user" || item.kind === "turn_end") return false;
    if (item.kind === "assistant" && hasVisibleAssistantOutput(item)) return true;
  }
  return false;
}

function SideChoices({ tab, thread, busy }: { tab: TabState; thread: SideChatThread; busy: boolean }) {
  const catalog = useApp(s => s.harnessCatalog);
  const lastInit = useApp(s => s.lastInit);
  const initModelCache = useApp(s => s.initModelCache);
  const provider = useApp(s => s.provider);
  const guardEnabled = useApp(s => s.guardEnabled);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [tab.id, thread.id]);

  useEffect(() => {
    if (busy) setOpen(false);
  }, [busy]);

  const { models, efforts, mainModel, effort, autoEffort } = sideChatOptions(
    { harnessCatalog: catalog, lastInit, initModelCache, provider, guardEnabled },
    tab,
    thread,
  );
  const choose = (key: "model" | "effort", value: string) =>
    useApp.getState().setSideChoice(tab.id, thread.id, key, value);
  const locked = thread.live && tab.harness === "claude";

  if (models.length === 0 && efforts.length === 0) return null;

  const mainModelName =
    models.find((m) => m.value === mainModel)?.name ??
    (mainModel && mainModel !== "default" ? mainModel : undefined);
  const selectedModelName = thread.model
    ? (models.find((m) => m.value === thread.model)?.name ?? thread.model)
    : undefined;
  const modelLabel =
    selectedModelName ?? mainModelName ?? (models.length > 0 ? "跟随主会话" : harnessLabel(tab.harness));

  const modelOptions =
    models.length > 0
      ? [
          {
            value: "",
            label: "跟随主会话",
            ...(mainModelName ? { description: mainModelName } : {}),
          },
          ...models.map((m) => ({
            value: m.value,
            label: m.name,
            ...("description" in m && typeof m.description === "string" && m.description
              ? { description: m.description }
              : {}),
          })),
        ]
      : [];

  const autoEffortLabel = autoEffort ? formatEffortLabel(autoEffort) : undefined;
  const effortLabel = effort ? formatEffortLabel(effort) : undefined;
  const effortOptions =
    efforts.length > 0
      ? [
          {
            value: "",
            label: "自动",
            headerLabel: autoEffortLabel ? `自动 · ${autoEffortLabel}` : "自动",
            description: autoEffortLabel
              ? `跟随主会话（当前：${autoEffortLabel}）`
              : "使用模型默认思考强度",
          },
          ...efforts.map((e) => ({
            value: e.value,
            label: formatEffortLabel(e.value, e.name),
            ...("description" in e && typeof e.description === "string" && e.description
              ? { description: e.description }
              : {}),
          })),
        ]
      : [];

  const baseTitle = !thread.model && mainModelName ? `跟随主会话 · ${mainModelName}` : modelLabel;
  const withEffortTitle = effortLabel ? `${baseTitle} · ${effortLabel}` : baseTitle;
  const triggerTitle = locked
    ? `${withEffortTitle}（Claude 思考强度在启动时确定，清空后可重新选择）`
    : withEffortTitle;

  return (
    <UnifiedModelEffortPill
      sideChat
      modelLabel={modelLabel}
      modelSubtitle={baseTitle}
      modelValue={thread.model ?? ""}
      modelOptions={modelOptions}
      onModelChange={models.length > 0 ? (value) => choose("model", value) : undefined}
      effortLabel={effortLabel}
      effortValue={thread.effort ?? ""}
      effortOptions={effortOptions}
      onEffortChange={efforts.length > 0 && !locked ? (value) => choose("effort", value) : undefined}
      onEffortReset={efforts.length > 0 && !locked ? () => choose("effort", "") : undefined}
      effortResetDisabled={!thread.effort}
      disabled={busy || (models.length === 0 && locked)}
      align="left"
      triggerTitle={triggerTitle}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

export function SideChatView({
  tab,
  threadId,
  fullscreen = false,
  autoFullscreen = false,
}: {
  tab: TabState;
  threadId?: string;
  fullscreen?: boolean;
  autoFullscreen?: boolean;
}) {
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const canLaunch = useApp(state => canLaunchTab(state, tab) && hasCapability(tab.harness, "chat.side"));
  const unavailableReason = useApp(state => tabUnavailableReason(state, tab)) || "不支持侧边会话";
  const {
    clearSideChat,
    setSideChatDraft,
    sendSideChat,
    stopSideChat,
    toggleRightPanelFullscreen,
  } = useApp.getState();

  const threads = sideChat?.threads ?? [];
  const activeThread =
    (threadId ? threads.find((thread) => thread.id === threadId) : undefined) ??
    threads.find((thread) => thread.id === sideChat?.activeId) ??
    threads[0] ??
    null;

  const activeThreadId = activeThread?.id;
  const items = activeThread?.chat.items ?? [];
  const draft = activeThread?.draft ?? "";
  const status = activeThread?.chat.status ?? "idle";
  const running = status === "running" || status === "starting";

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ime = useImeGuard();
  const historyIndexRef = useRef(-1);
  const savedDraftRef = useRef("");
  const promptHistory = useMemo(() => collectPromptHistory(items), [items]);

  useEffect(() => {
    historyIndexRef.current = -1;
    savedDraftRef.current = "";
  }, [tab.id, activeThreadId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, tab.id, activeThreadId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft, tab.id, activeThreadId]);

  const handleSend = () => {
    if (!draft.trim() || running || !canLaunch) return;
    historyIndexRef.current = -1;
    savedDraftRef.current = "";
    void sendSideChat(undefined, tab.id, activeThreadId);
  };

  const handleBodyDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (autoFullscreen) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("[data-sidechat-interactive], button, textarea, input, a, pre, code")) {
      return;
    }
    if ((window.getSelection()?.toString() ?? "").trim().length > 0) return;
    toggleRightPanelFullscreen(tab.id);
  };

  return (
    <>
      {/* Scrollable Message Stream */}
      <div
        ref={scrollRef}
        onDoubleClick={handleBodyDoubleClick}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div
          className={`mx-auto flex min-h-full w-full max-w-[760px] flex-col gap-4 px-6 ${
            fullscreen ? "py-6" : "py-4"
          }`}
        >
          {items.length === 0 && !running ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
              <IconSideChat size={18} className="text-subtle" />
              <p className="text-[13px] text-muted">在不打断主对话的情况下随时提问</p>
              <p className="text-[11.5px] text-subtle">
                {autoFullscreen ? "窗口过窄，工作台已切换为全屏视图" : fullscreen ? "双击空白处或点击右上角退出全屏视图" : "双击顶栏或空白处可切换全屏视图"}
              </p>
            </div>
          ) : (
            <>
              {items.map((item, index) => (
                <SideChatItem
                  key={item.id}
                  item={item}
                  tabId={tab.id}
                  threadId={activeThread?.id}
                  live={index === items.length - 1 && status === "running"}
                  hasAssistant={
                    item.kind === "turn_end" ? turnHasAssistantBefore(items, index) : undefined
                  }
                />
              ))}
              {running && !currentTurnHasAssistantOutput(items) && (
                <div
                  aria-live="polite"
                  className="flex items-center gap-1.5 font-mono text-[12px] leading-none tracking-[0.01em]"
                >
                  <span aria-hidden="true" className="turn-glyph text-[11px] text-muted">
                    ✦
                  </span>
                  <span className="status-shimmer font-medium">
                    {status === "starting" ? "正在启动" : "正在思考"}
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Composer Footer */}
      <div className="mx-auto w-full max-w-[760px] px-6 pb-5">
        {!canLaunch && (
          <div className="mb-2 flex items-center gap-1.5 rounded-[9px] border border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn">
            <IconAlertCircle size={13} />
            <span>{unavailableReason}</span>
          </div>
        )}
        {activeThread && <AgentQuestionDock key={`dock:${activeThread.id}`} chat={activeThread.chat} tabId={tab.id} threadId={activeThread.id} />}
        {activeThread && <BackgroundTasks key={activeThread.id} chat={activeThread.chat} tabId={tab.id} threadId={activeThread.id} />}
        <div className="composer-card relative isolate rounded-[20px] px-4 pb-2 pt-3.5">
          <ComposerWeather quiet={items.length > 0 || !canLaunch || running} />
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(event) => {
              historyIndexRef.current = -1;
              savedDraftRef.current = "";
              setSideChatDraft(event.target.value, tab.id, activeThreadId);
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={(event) => {
              if (ime.isImeEvent(event)) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSend();
                return;
              }
              if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
              if (event.key === "ArrowUp") {
                const el = event.currentTarget;
                const selStart = el.selectionStart ?? 0;
                const onFirstLine = !el.value.slice(0, selStart).includes("\n");
                const canEnter = historyIndexRef.current === -1 && !draft.trim();
                const canStep = historyIndexRef.current >= 0 && onFirstLine;
                if (canEnter || canStep) {
                  const next = stepPromptHistory(
                    promptHistory,
                    historyIndexRef.current,
                    draft,
                    savedDraftRef.current,
                    "up",
                  );
                  if (next) {
                    event.preventDefault();
                    historyIndexRef.current = next.index;
                    savedDraftRef.current = next.savedDraft;
                    setSideChatDraft(next.text, tab.id, activeThreadId);
                    requestAnimationFrame(() => {
                      const ta = textareaRef.current;
                      if (ta) ta.selectionStart = ta.selectionEnd = next.text.length;
                    });
                  }
                }
              } else if (event.key === "ArrowDown" && historyIndexRef.current >= 0) {
                const el = event.currentTarget;
                const selEnd = el.selectionEnd ?? el.value.length;
                const onLastLine = !el.value.slice(selEnd).includes("\n");
                if (onLastLine) {
                  const next = stepPromptHistory(
                    promptHistory,
                    historyIndexRef.current,
                    draft,
                    savedDraftRef.current,
                    "down",
                  );
                  if (next) {
                    event.preventDefault();
                    historyIndexRef.current = next.index;
                    savedDraftRef.current = next.savedDraft;
                    setSideChatDraft(next.text, tab.id, activeThreadId);
                    requestAnimationFrame(() => {
                      const ta = textareaRef.current;
                      if (ta) ta.selectionStart = ta.selectionEnd = next.text.length;
                    });
                  }
                }
              }
            }}
            placeholder="随时提问…"
            className="block max-h-[240px] min-h-[24px] w-full resize-none bg-transparent p-0 text-prose leading-[1.6] text-ink outline-none placeholder:text-subtle"
          />
          <div className="mt-3.5 flex items-center justify-between gap-x-2">
            <div className="-ml-1.5 flex min-w-0 flex-1 items-center gap-0.5">
              {activeThread && <SideChoices tab={tab} thread={activeThread} busy={running} />}
              {items.length > 0 && !running && (
                <button
                  type="button"
                  onClick={() => clearSideChat(tab.id, activeThreadId)}
                  title="清空当前侧边聊天并同步最新主会话上下文"
                  aria-label="清空当前侧边聊天并同步最新主会话上下文"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconRefresh size={14} />
                </button>
              )}
            </div>
            <div className="-mr-1.5 flex shrink-0 items-center gap-1.5">
              {running ? (
                <button
                  type="button"
                  onClick={() => void stopSideChat(tab.id, activeThreadId)}
                  title="停止"
                  aria-label="停止侧边聊天"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-[background-color,transform] hover:bg-active active:scale-[0.94]"
                >
                  <IconStop size={14} />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim() || !canLaunch}
                  onClick={handleSend}
                  title="发送 (Enter)"
                  aria-label="发送"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink transition-[background-color,color,opacity,transform] hover:opacity-90 active:scale-[0.94] disabled:bg-hover disabled:text-subtle disabled:opacity-100 disabled:active:scale-100"
                >
                  <IconSend size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export function SideChatPane({
  tab,
  fullscreen = false,
}: {
  tab: TabState;
  fullscreen?: boolean;
}) {
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const sessionAliases = useApp((state) => state.workspace.sessionAliases);
  const {
    closeSideChat,
    setSideChatFullscreen,
    toggleSideChatFullscreen,
    createSideChatThread,
    selectSideChatThread,
    closeSideChatThread,
    toggleSidebarCollapsed,
  } = useApp.getState();

  const threads = sideChat?.threads ?? [];
  const activeThread =
    threads.find((thread) => thread.id === sideChat?.activeId) ?? threads[0] ?? null;

  const activeThreadId = activeThread?.id;

  const firstPrompt = tab.chat.items.find((item) => item.kind === "user");
  const sessionKey = tab.chat.sessionId ?? tab.id;
  const mainTitle =
    sessionAliases[sessionKey] ??
    tab.title ??
    (firstPrompt?.kind === "user" && firstPrompt.text ? firstPrompt.text.slice(0, 40) : "新会话");

  const handleHeaderDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, [role='tab']")) return;
    toggleSideChatFullscreen(tab.id);
  };

  const containerClass = fullscreen
    ? "flex h-full min-h-0 flex-1 flex-col bg-canvas"
    : "flex h-full min-h-0 w-[min(440px,45%)] min-w-[320px] shrink-0 flex-col border-l border-line bg-canvas";

  return (
    <aside aria-label="侧边聊天" className={containerClass}>
      {/* Top Bar */}
      <div
        onDoubleClick={handleHeaderDoubleClick}
        className={`flex h-12 shrink-0 items-center gap-1.5 border-b border-line/70 px-3 ${
          fullscreen && sidebarCollapsed ? "pl-[76px]" : ""
        }`}
      >
        {fullscreen && sidebarCollapsed && (
          <button
            type="button"
            onClick={() => toggleSidebarCollapsed()}
            title="展开侧边栏"
            aria-label="展开侧边栏"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconSidebar size={16} />
          </button>
        )}

        {fullscreen && (
          <>
            <button
              type="button"
              onClick={() => setSideChatFullscreen(false, tab.id)}
              title={`返回分屏视图 · ${mainTitle}`}
              className="flex min-w-0 shrink-0 items-center gap-1.5 rounded-[8px] px-2 py-1 text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconSideChat size={14} className="shrink-0" />
              <span className="max-w-[200px] truncate">{mainTitle}</span>
            </button>
            <IconChevronRight size={13} className="shrink-0 text-subtle" />
          </>
        )}

        {/* Multi-thread Tab Strip */}
        <div
          role="tablist"
          aria-label="侧边聊天标签"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {threads.map((thread) => {
            const isActive = thread.id === activeThreadId;
            const threadRunning =
              thread.chat.status === "running" || thread.chat.status === "starting";
            return (
              <div
                key={thread.id}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                onClick={() => selectSideChatThread(thread.id, tab.id)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectSideChatThread(thread.id, tab.id);
                  }
                }}
                title={thread.title}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-[12.5px] transition-colors ${
                  isActive
                    ? "bg-active font-medium text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconSideChat size={13} className="shrink-0 opacity-80" />
                <span className="max-w-[140px] truncate">{thread.title}</span>
                {threadRunning && (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label="运行中" />
                )}
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeSideChatThread(thread.id, tab.id);
                  }}
                  title="关闭标签"
                  aria-label={`关闭 ${thread.title}`}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink ${
                    isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                  }`}
                >
                  <IconX size={12} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => createSideChatThread(tab.id)}
            title="新建侧边聊天"
            aria-label="新建侧边聊天"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconPlus size={14} />
          </button>
        </div>

        {/* Right Controls */}
        {fullscreen ? (
          <button
            type="button"
            onClick={() => setSideChatFullscreen(false, tab.id)}
            title="退出全屏视图（也可双击顶栏切换）"
            aria-label="退出全屏"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconMinimize size={14} />
          </button>
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => toggleSideChatFullscreen(tab.id)}
              title="全屏视图（也可双击切换）"
              aria-label="全屏视图"
              className="flex h-7 w-7 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconMaximize size={14} />
            </button>
            <button
              type="button"
              onClick={() => closeSideChat(tab.id)}
              title="收起侧边聊天"
              aria-label="收起侧边聊天"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-active text-ink transition-colors hover:bg-hover"
            >
              <IconPanelRight size={14} />
            </button>
          </div>
        )}
      </div>

      <SideChatView tab={tab} threadId={activeThreadId} fullscreen={fullscreen} />
    </aside>
  );
}

function SideChatItem({
  item,
  tabId,
  threadId,
  live,
  hasAssistant = true,
}: {
  item: Item;
  tabId: string;
  threadId?: string;
  live: boolean;
  hasAssistant?: boolean;
}) {
  switch (item.kind) {
    case "user":
      if (item.images.length === 0 && isInterruptedUserText(item.text)) {
        return (
          <div
            data-sidechat-interactive
            className="select-text text-[13px] leading-[1.55] text-muted"
          >
            {INTERRUPTED_TURN_LABEL}
          </div>
        );
      }
      return (
        <div className="flex justify-end">
          <div
            data-sidechat-interactive
            className="max-w-[86%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[12px] bg-user-bubble px-3.5 py-2 text-prose leading-[1.6] text-user-bubble-ink"
          >
            {item.text}
          </div>
        </div>
      );
    case "assistant":
      if (!hasVisibleAssistantOutput(item)) return null;
      return (
        <div data-sidechat-interactive className="flex flex-col gap-1.5">
          {item.blocks.map((block, index) => (
            <SideChatBlock
              key={index}
              block={block}
              caret={live && index === item.blocks.length - 1 && item.streamed}
            />
          ))}
        </div>
      );
    case "turn_end":
      if (item.interrupted) {
        return (
          <div
            data-sidechat-interactive
            className="select-text text-[13px] leading-[1.55] text-muted"
          >
            {INTERRUPTED_TURN_LABEL}
          </div>
        );
      }
      if (item.isError) {
        return (
          <div data-sidechat-interactive className="font-mono text-[11px] text-subtle">
            <span className="text-danger">{item.text || "本轮出错"}</span>
          </div>
        );
      }
      if (!hasAssistant) {
        return null;
      }
      return (
        <div data-sidechat-interactive className="font-mono text-[11px] text-subtle">
          <span>{formatSeconds(item.durationMs)}</span>
        </div>
      );
    case "notice":
      if (item.task) return <div data-sidechat-interactive className="flex"><TaskNotice item={item} tabId={tabId} threadId={threadId} /></div>;
      return (
        <div
          data-sidechat-interactive
          className={`text-[12px] leading-[1.5] ${
            item.level === "error" ? "text-danger" : item.level === "warn" ? "text-warn" : "text-muted"
          }`}
        >
          {item.text}
        </div>
      );
  }
}

function SideChatBlock({ block, caret }: { block: Block; caret: boolean }) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);

  const isThinking = block.kind === "thinking";
  const thinkingDone = isThinking ? block.done : true;
  const thinkingText = isThinking ? block.text : "";
  const open = manualOpen ?? !thinkingDone;
  const showBody = isThinking && open && (thinkingText.length > 0 || thinkingDone);

  useEffect(() => {
    if (!showBody || thinkingDone || !pinnedRef.current) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thinkingText, showBody, thinkingDone]);

  if (block.kind === "text") {
    return (
      <div className={`text-prose ${caret ? "streaming-caret" : ""}`}>
        <Markdown text={block.text} />
      </div>
    );
  }
  if (block.kind === "thinking") {
    if (block.done && !block.text) return null;
    return (
      <div className="flex flex-col items-start">
        <button
          type="button"
          onClick={() => {
            const next = !open;
            if (next) pinnedRef.current = true;
            setManualOpen(next);
          }}
          className="-ml-2 inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <span className={!block.done ? "status-shimmer font-medium" : undefined}>
            {block.done ? "已思考" : "思考中"}
          </span>
          {showBody ? (
            <IconChevronDown size={13} className="opacity-70" />
          ) : (
            <IconChevronRight size={13} className="opacity-70" />
          )}
        </button>
        {showBody && (
          <div
            ref={bodyRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
            className={`mt-1.5 ml-1 w-full select-text whitespace-pre-wrap border-l border-line/70 pl-3 text-[12.5px] leading-[1.6] text-muted ${
              !block.done ? "max-h-[180px] overflow-y-auto pr-1" : ""
            } ${caret && !block.done ? "streaming-caret" : ""}`}
          >
            {block.text}
          </div>
        )}
      </div>
    );
  }
  return null;
}
