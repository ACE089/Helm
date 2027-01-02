import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import { normalizeQuotedText } from "../chat/composer-model";
import { retryLabel } from "../chat/retry";
import { HARNESSES, hasCapability, harnessLabel, type HarnessId } from "../harness";
import { msg, useUiLanguage } from "../locale";
import {
  IconAlertCircle,
  IconChevronDown,
  IconCopy,
  IconFolderPlus,
  IconPencil,
  IconPlus,
  IconQuote,
  IconRouter,
  IconSend,
  IconStop,
  IconTarget,
  IconX,
} from "../ui/Icons";
import { UnifiedModelEffortPill } from "../ui/ModelEffortPill";
import { QueuedPromptsDock } from "../ui/QueuedPromptsDock";
import {
  QuoteChip,
  QuoteHoverPopover,
  computeQuotePopoverAnchor,
  type QuotePopoverAnchor,
} from "../ui/QuoteChip";
import { useScheduleAttachments } from "../ui/ScheduleAttachments";
import { SettingSelect } from "../ui/SettingSelect";
import { writeClipboardText } from "../ui/clipboard";
import { isImeComposing, useImeGuard } from "../ui/ime";
import {
  clampPopoverPosition,
  computeSelectionToolbarPosition,
  type SelectionMenuAnchor,
} from "../ui/quote-menu-position";
import { modelsFor, openReference } from "./catalog";
import {
  IDLE_ROTATE,
  activePendingBoundary,
  newRouterConversation,
  previewTitles,
  respondRouter,
  scheduleAttachmentsOnly,
  sendRouter,
  sendRouterQueuedNow,
  setRouterEffort,
  setRouterModel,
  stopRouter,
} from "./controller";
import { effortOptionsFor, resolveRouterEffort } from "./effort";
import {
  ROUTER_QUEUE_ID,
  addDraftQuote,
  configure,
  loadOlder,
  pagedEntries,
  removeDraftQuote,
  removeRouterQueueItem,
  updateDraftAttachments,
  updateRouterQueueItem,
  useRouter,
  type Exchange,
  type RouterQuote,
} from "./ledger";
import {
  action,
  AgentIcon,
  ConversationRow,
  primary,
  Report,
  ReportHeader,
  SessionBoundaryDivider,
  useReferenceAvailable,
  useReferenceTitle,
} from "./Results";
import { TitlePreview } from "./TitlePreview";
import { summarizeCollapsedRouter } from "./ui-state";
import { shouldLoadOlderOnScroll, showNewer, showOlder, tailWindow, visibleRange, type Window } from "./window";

function ModelPicker() {
  const [open, setOpen] = useState(false);
  const { harness, models, efforts } = useRouter((s) => s.prefs);
  const busy = useRouter((s) => !!s.busy);
  useApp((s) => s.harnessCatalog[harness]);
  useApp((s) => s.lastInit);
  useApp((s) => s.initModelCache);
  useApp((s) => s.provider);
  useEffect(() => {
    void useApp.getState().refreshHarnessModels(harness);
  }, [harness]);
  const app = useApp.getState();
  const model = models[harness] || "";
  const choices = modelsFor(app, harness).filter((m) => m.value && m.value !== "default");
  const effortChoices = effortOptionsFor(app, harness, model);
  const effort = resolveRouterEffort(app, harness, model, efforts[harness]);
  return (
    <>
      <SettingSelect
        value={harness}
        filterLabel={msg("Router Agent")}
        up
        disabled={busy}
        options={HARNESSES.filter(h => hasCapability(h.id, "router")).map((h) => ({ value: h.id, label: h.label, icon: <AgentIcon id={h.id} /> }))}
        onChange={(v) => setRouterModel(v as HarnessId)}
      />
      <span aria-hidden="true" className="mx-0.5 h-3 w-px shrink-0 bg-line-default" />
      <UnifiedModelEffortPill
        align="left"
        open={open}
        onOpenChange={setOpen}
        disabled={busy}
        modelLabel={choices.find((choice) => choice.value === model)?.label ?? (model || msg("默认模型"))}
        modelValue={model}
        modelOptions={[{ value: "", label: msg("默认模型") }, ...choices]}
        onModelChange={(v) => setRouterModel(harness, v)}
        effortLabel={effortChoices.length ? effortChoices.find((choice) => choice.value === effort)?.label ?? msg("默认") : undefined}
        effortValue={effort}
        effortOptions={effortChoices.length ? [{ value: "", label: msg("默认") }, ...effortChoices] : []}
        onEffortChange={(v) => setRouterEffort(harness, v)}
        onEffortReset={() => setRouterEffort(harness, "")}
        effortResetDisabled={!effort}
      />
    </>
  );
}

function Permission() {
  const pending = useRouter((s) => s.chat?.pending[0]);
  if (!pending) return null;
  const respond = (allow: boolean, id?: string) => void respondRouter(pending.requestId, allow, id);
  const requestText = msg("Router 请求使用 {tool}", { tool: "\u0001tool\u0001" }).split("\u0001");
  return (
    <div className="router-proposal-card rounded-xl p-3.5 text-ui">
      <p className="flex items-center gap-2 text-ui-xs text-muted">
        <span className="size-1.5 shrink-0 rounded-full bg-warn" />
        <span>
          {requestText.map((part, i) =>
            part === "tool" ? (
              <span key={i} className="font-medium text-ink">{pending.toolName}</span>
            ) : (
              <Fragment key={i}>{part}</Fragment>
            ),
          )}
        </span>
      </p>
      <pre className="mt-2.5 max-h-28 select-text overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-canvas/85 p-2.5 font-mono text-code-sm text-muted">
        {pending.description || JSON.stringify(pending.input)}
      </pre>
      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        <button type="button" className={action + " px-3 py-1.5"} onClick={() => respond(false)}>
          {msg("拒绝")}
        </button>
        {pending.question?.source !== "codex" &&
          (pending.acpOptions ? (
            pending.acpOptions
              .filter((o) => o.kind === "allow_once")
              .map((o) => (
                <button type="button" key={o.optionId} className={primary} onClick={() => respond(true, o.optionId)}>
                  {o.name}
                </button>
              ))
          ) : (
            <button type="button" className={primary} onClick={() => respond(true)}>
              {msg("允许一次")}
            </button>
          ))}
      </div>
    </div>
  );
}

const ROUTER_ESCAPE_BLOCKER_SELECTOR =
  '[role="dialog"][aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], [data-sidebar-menu]';

export function shouldHandleRouterEscape(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing" | "keyCode">,
  section: Element | null,
  settingsOpen: boolean,
  doc: ParentNode = document,
): boolean {
  if (isImeComposing(event as KeyboardEvent) || event.key !== "Escape" || event.defaultPrevented) {
    return false;
  }
  if (settingsOpen) return false;
  if (section?.closest("[inert]")) return false;
  for (const el of doc.querySelectorAll(ROUTER_ESCAPE_BLOCKER_SELECTOR)) {
    if (!el.closest("[inert]")) return false;
  }
  return true;
}

export interface ReportReturnView {
  scrollTop: number;
  win: Window;
  follow: boolean;
  readingStart: boolean;
}

export function resolveLeavingReport(
  saved: ReportReturnView,
  currentWin: Window,
): {
  follow: boolean;
  readingStart: boolean;
  pendingRestoreScroll: number | null;
  restoreScrollTop: number | null;
  skipAutoScroll: boolean;
  nextWin: Window | null;
} {
  const winChanged = saved.win.first !== currentWin.first || saved.win.last !== currentWin.last;
  return {
    follow: saved.follow,
    readingStart: saved.readingStart,
    pendingRestoreScroll: winChanged ? saved.scrollTop : null,
    restoreScrollTop: winChanged ? null : saved.scrollTop,
    skipAutoScroll: true,
    nextWin: winChanged ? saved.win : null,
  };
}

export function computeTranscriptAutoScroll(input: {
  skipAutoScroll: boolean;
  follow: boolean;
  hasSelected: boolean;
  hasPending: boolean;
}): {
  nextSkipAutoScroll: boolean;
  shouldApplyFollowScroll: boolean;
  shouldScrollToBottomForPending: boolean;
} {
  return {
    nextSkipAutoScroll: false,
    shouldApplyFollowScroll:
      !input.skipAutoScroll && input.follow && !input.hasSelected && !input.hasPending,
    shouldScrollToBottomForPending: !input.hasSelected && input.hasPending,
  };
}

type RouterQuoteMenu = {
  mode: "selection" | "context";
  left: number;
  top: number;
  text: string;
  anchor?: SelectionMenuAnchor;
};

function closestRouterRowElement(node: Node | null | undefined): HTMLElement | null {
  if (!node) return null;
  const el =
    typeof (node as Element).closest === "function"
      ? (node as Element)
      : node.parentElement;
  return el?.closest<HTMLElement>("[data-row], [data-router-report]") ?? null;
}

function Transcript({ selected, onQuote }: { selected?: Exchange; onQuote: (text: string) => void }) {
  const lang = useUiLanguage();
  const pending = useRouter(s => s.chat?.pending[0]?.requestId);
  const report = useRouter(s => s.report);
  const busy = useRouter(s => s.busy);
  const prefs = useRouter(s => s.prefs);
  const activity = useRouter(s => s.chat?.retry ? retryLabel(s.chat.retry) : s.activity);
  const hasMore = useRouter(s => s.hasMore);
  const topicSince = useRouter(s => s.topicSince);
  const all = useRouter((s) => s.entries);
  const pageStart = useRouter((s) => s.pageStart);
  const entries = useMemo(() => pagedEntries({ entries: all, pageStart }), [all, pageStart]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (busy || !prefs.lastActivity) return;
    const remaining = prefs.lastActivity + IDLE_ROTATE + 25 - Date.now();
    if (remaining <= 0) {
      setNowTick(Date.now());
      return;
    }
    const timer = setTimeout(() => setNowTick(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [busy, prefs.lastActivity]);
  const pendingBoundary = useMemo(
    () => activePendingBoundary({ prefs, entries: all, busy, topicSince }, nowTick),
    [prefs, all, busy, topicSince, nowTick],
  );
  const ref = useRef<HTMLDivElement>(null);
  const quoteMenuRef = useRef<HTMLDivElement>(null);
  const selectingRef = useRef(false);
  const selectionRafRef = useRef<number | null>(null);
  const [quoteMenu, setQuoteMenu] = useState<RouterQuoteMenu | null>(null);

  const readSelection = useCallback(() => {
    const root = ref.current;
    if (!root || typeof window === "undefined" || typeof window.getSelection !== "function") return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const anchorEl =
      typeof (sel.anchorNode as Element | null)?.closest === "function"
        ? (sel.anchorNode as Element)
        : sel.anchorNode?.parentElement;
    if (anchorEl?.closest("button, input, textarea, [contenteditable='true']")) return null;
    const inRoot =
      (sel.anchorNode && root.contains(sel.anchorNode)) ||
      (sel.focusNode && root.contains(sel.focusNode));
    if (!inRoot) return null;
    if (!closestRouterRowElement(sel.anchorNode) && !closestRouterRowElement(sel.focusNode)) return null;
    const text = normalizeQuotedText(sel.toString());
    if (!text) return null;
    return { text, range: sel.getRangeAt(0) };
  }, []);

  const openSelectionToolbar = useCallback((pointerHint?: { x: number; y: number }) => {
    const root = ref.current;
    const active = readSelection();
    if (!root || !active) {
      setQuoteMenu(prev => (prev?.mode === "selection" ? null : prev));
      return;
    }
    const { text, range } = active;
    const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 || r.height > 0);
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
    const rootRect = root.getBoundingClientRect();
    const centerX =
      Number.isFinite(minLeft) && Number.isFinite(maxRight)
        ? (minLeft + maxRight) / 2
        : (pointerHint?.x ?? rootRect.left + rootRect.width / 2);
    const anchor: SelectionMenuAnchor = {
      centerX,
      minTop,
      maxBottom,
      rootTop: rootRect.top,
      rootBottom: rootRect.bottom,
      pointerY: pointerHint?.y,
    };
    const { left, top } = computeSelectionToolbarPosition({
      anchor,
      width: 112,
      height: 36,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setQuoteMenu({ mode: "selection", left, top, text, anchor });
  }, [readSelection]);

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
  }, [quoteMenu, lang]);

  useEffect(() => {
    const scheduleShow = (pointerHint?: { x: number; y: number }) => {
      if (selectionRafRef.current !== null) cancelAnimationFrame(selectionRafRef.current);
      selectionRafRef.current = requestAnimationFrame(() => {
        selectionRafRef.current = null;
        openSelectionToolbar(pointerHint);
      });
    };
    const onWindowMouseUp = (event: MouseEvent) => {
      if (!selectingRef.current) return;
      selectingRef.current = false;
      if (event.button !== 0) return;
      scheduleShow({ x: event.clientX, y: event.clientY });
    };
    const onDocumentKeyUp = (event: KeyboardEvent) => {
      if (!event.shiftKey) return;
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
        scheduleShow();
      }
    };
    const onSelectionChange = () => {
      if (selectingRef.current) return;
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setQuoteMenu(prev => (prev?.mode === "selection" ? null : prev));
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
  }, [openSelectionToolbar]);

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
  const follow = useRef(true);
  const readingStart = useRef(true);
  const prevScrollTop = useRef(0);
  const anchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  const returnView = useRef<ReportReturnView | null>(null);
  const pendingRestoreScroll = useRef<number | null>(null);
  const skipAutoScroll = useRef(false);
  const paging = useRef(false);
  const [winState, setWinState] = useState<{ topic: number | undefined; win: Window }>({
    topic: topicSince,
    win: tailWindow,
  });
  const win = winState.topic === topicSince ? winState.win : tailWindow;
  const setWin = (next: Window | ((prev: Window) => Window)) =>
    setWinState((curr) => {
      const base = curr.topic === topicSince ? curr.win : tailWindow;
      return { topic: topicSince, win: typeof next === "function" ? next(base) : next };
    });
  const [scrollable, setScrollable] = useState(true);
  const ids = useMemo(() => entries.map((e) => e.id), [entries]);
  const floorOf = (rows: Exchange[]) => {
    if (topicSince === undefined) return 0;
    const i = rows.findIndex((e) => e.at >= topicSince);
    return i < 0 ? rows.length : i;
  };
  const { from, to } = visibleRange(ids, win, floorOf(entries));
  const rows = entries.slice(from, to);
  const tail = entries.at(-1)?.id;
  const remember = () => {
    const el = ref.current;
    if (!el) return;
    for (const node of el.querySelectorAll<HTMLElement>("[data-row]")) {
      if (node.offsetTop + node.offsetHeight > el.scrollTop) {
        anchor.current = { id: node.dataset.row!, offset: node.offsetTop - el.scrollTop };
        return;
      }
    }
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (pendingRestoreScroll.current !== null) {
      el.scrollTop = pendingRestoreScroll.current;
      prevScrollTop.current = el.scrollTop;
      pendingRestoreScroll.current = null;
      skipAutoScroll.current = true;
      return;
    }
    const kept = anchor.current;
    anchor.current = undefined;
    if (!kept) return;
    const node = [...el.querySelectorAll<HTMLElement>("[data-row]")].find((n) => n.dataset.row === kept.id);
    if (node) {
      el.scrollTop = node.offsetTop - kept.offset;
      prevScrollTop.current = el.scrollTop;
    }
  }, [win]);
  const lastView = useRef<{ report?: string; tail?: string; topicSince?: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const previous = lastView.current;
    if (previous && previous.report === report && previous.tail === tail && previous.topicSince === topicSince) return;
    const enteringReport = !previous?.report && !!report;
    const leavingReport = !!previous?.report && !report && previous.tail === tail && previous.topicSince === topicSince;
    lastView.current = { report, tail, topicSince };
    if (enteringReport) {
      returnView.current = {
        scrollTop: prevScrollTop.current,
        win,
        follow: follow.current,
        readingStart: readingStart.current,
      };
      el.scrollTop = 0;
      prevScrollTop.current = 0;
      return;
    }
    if (leavingReport && returnView.current) {
      const saved = returnView.current;
      returnView.current = null;
      const plan = resolveLeavingReport(saved, win);
      follow.current = plan.follow;
      readingStart.current = plan.readingStart;
      skipAutoScroll.current = plan.skipAutoScroll;
      if (plan.nextWin) {
        pendingRestoreScroll.current = plan.pendingRestoreScroll;
        setWin(plan.nextWin);
      } else if (plan.restoreScrollTop !== null) {
        el.scrollTop = plan.restoreScrollTop;
        prevScrollTop.current = el.scrollTop;
      }
      return;
    }
    returnView.current = null;
    pendingRestoreScroll.current = null;
    skipAutoScroll.current = false;
    el.scrollTop = selected ? 0 : el.scrollHeight;
    prevScrollTop.current = el.scrollTop;
    follow.current = true;
    readingStart.current = true;
    setWin(tailWindow);
  }, [report, tail, topicSince]);
  useLayoutEffect(() => {
    const el = ref.current;
    const plan = computeTranscriptAutoScroll({
      skipAutoScroll: skipAutoScroll.current,
      follow: follow.current,
      hasSelected: Boolean(selected),
      hasPending: Boolean(pending),
    });
    skipAutoScroll.current = plan.nextSkipAutoScroll;
    if (el && plan.shouldApplyFollowScroll) {
      // Keep the conclusion visible even if a long answer arrives in one event.
      const answer = el.querySelector<HTMLElement>("[data-latest] [data-answer]");
      const start = readingStart.current && answer ? answer.offsetTop - 12 : el.scrollHeight;
      el.scrollTop = Math.min(start, el.scrollHeight);
      prevScrollTop.current = el.scrollTop;
    }
    if (el && plan.shouldScrollToBottomForPending) el.scrollTop = el.scrollHeight;
    if (el) setScrollable(el.scrollHeight > el.clientHeight + 1);
  }, [entries, activity, selected, win, topicSince, pending]);
  const older = async () => {
    if (paging.current || selected) return;
    paging.current = true;
    follow.current = false;
    try {
      if (visibleRange(ids, win, floorOf(entries)).from === 0) {
        if (!(await loadOlder())) return;
      }
      const latest = pagedEntries(useRouter.getState());
      remember();
      setWin((w) => showOlder(latest.map((e) => e.id), w, floorOf(latest)));
    } finally {
      paging.current = false;
    }
  };
  const newer = () => {
    if (selected || to >= ids.length) return;
    follow.current = false;
    remember();
    setWin((w) => showNewer(ids, w, floorOf(entries)));
  };
  const hasEarlier = from > 0 || hasMore;
  const empty = !selected && !rows.length && !busy;
  return (
    <div
      ref={ref}
      role="region"
      aria-label={selected ? msg("任务汇报") : msg("Router 对话")}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, textarea, [contenteditable='true']")) return;
        selectingRef.current = true;
        setQuoteMenu(null);
      }}
      onContextMenu={(e) => {
        const target = e.target as HTMLElement | null;
        if (e.defaultPrevented || target?.closest("img, input, textarea, [contenteditable='true']")) return;
        const active = readSelection();
        if (!active) return;
        e.preventDefault();
        const { left, top } = clampPopoverPosition({
          x: e.clientX,
          y: e.clientY,
          width: 164,
          height: 80,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        });
        setQuoteMenu({ mode: "context", left, top, text: active.text });
      }}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (e.deltaY < 0 && (el.scrollHeight <= el.clientHeight + 1 || el.scrollTop <= 1) && hasEarlier) void older();
      }}
      onScroll={(e) => {
        if (quoteMenu) setQuoteMenu(null);
        const el = e.currentTarget;
        const prev = prevScrollTop.current;
        if (Math.abs(prev - el.scrollTop) > 1) readingStart.current = false;
        prevScrollTop.current = el.scrollTop;
        const canScroll = el.scrollHeight > el.clientHeight + 1;
        follow.current = !canScroll || el.scrollTop + el.clientHeight >= el.scrollHeight - 45;
        if (selected) return;
        if (
          shouldLoadOlderOnScroll({
            scrollTop: el.scrollTop,
            prevScrollTop: prev,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            hasEarlier,
          })
        ) {
          void older();
        } else if (canScroll && follow.current && to < ids.length) {
          newer();
        }
      }}
      className={`router-transcript relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 [&>[data-row]]:mx-auto [&>[data-row]]:max-w-[780px] ${
        empty ? "flex flex-col" : "space-y-7 py-6"
      }`}
    >
      {selected ? (
        <div data-router-report="">
          <Report row={selected} />
        </div>
      ) : (
        <>
          {hasEarlier && !scrollable && (
            <button type="button" className={action + " mx-auto flex"} onClick={() => void older()}>
              {msg("显示更早的对话")}
            </button>
          )}
          {rows.map((row, idx) => (
            <Fragment key={row.id}>
              {row.sessionBoundary && (from + idx > 0 || hasMore) && (
                <SessionBoundaryDivider reason={row.sessionBoundary} harness={row.harness} />
              )}
              <div data-row={row.id} data-latest={row.id === tail ? "" : undefined}>
                <ConversationRow row={row} />
              </div>
            </Fragment>
          ))}
          {!busy && rows.length > 0 && pendingBoundary && (
            <SessionBoundaryDivider reason={pendingBoundary} pending harness={prefs.harness} />
          )}
          {empty && (
            <div className="min-h-0 flex-1 [container:router-empty/size]">
              <div className="router-empty">
                <div className="router-emblem flex size-12 items-center justify-center rounded-2xl text-ink">
                  <IconRouter size={24} />
                </div>
                <p className="font-semibold tracking-tight text-ink">{msg("想跟进哪个任务？")}</p>
                <p className="max-w-[24em] text-balance text-ui leading-relaxed text-muted">
                  {msg("输入项目名或会话主题，查找会话、了解进度或安排下一步。")}
                </p>
              </div>
            </div>
          )}
          {busy && (
            <div role="status" className="mx-auto max-w-[780px] space-y-3">
              <div className="flex items-center gap-2 text-ui-sm">
                <IconRouter size={16} className="router-busy-icon text-ink" />
                <span className="status-shimmer font-medium">{activity || msg("正在回复")}</span>
              </div>
              <Permission />
            </div>
          )}
        </>
      )}
      {quoteMenu &&
        typeof document !== "undefined" &&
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
                window.getSelection?.()?.removeAllRanges();
                onQuote(quoted);
              }}
              className="flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <IconQuote size={13} className="shrink-0 text-muted" />
              <span className="truncate">{msg("引用回复")}</span>
            </button>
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
          </div>,
          document.body,
        )}
    </div>
  );
}

export function RouterPanel() {
  const {
    expanded,
    prefs,
    draft,
    draftQuotes,
    draftAttachments,
    scheduleOnly,
    queue,
    injected,
    queueHold,
    chat,
    busy,
    loaded,
    issue,
    entries,
    report,
    titlePreview,
  } = useRouter();
  const { onCompositionStart, onCompositionEnd, isImeEvent } = useImeGuard();
  const input = useRef<HTMLTextAreaElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const quotesWrapRef = useRef<HTMLDivElement>(null);
  const quoteHoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quoteCopyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoveredQuote, setHoveredQuote] = useState<{
    id: string;
    text: string;
    anchor: QuotePopoverAnchor;
  } | null>(null);
  const [copiedQuote, setCopiedQuote] = useState(false);

  const clearQuoteHover = useCallback(() => {
    if (quoteHoverCloseTimerRef.current !== null) {
      clearTimeout(quoteHoverCloseTimerRef.current);
      quoteHoverCloseTimerRef.current = null;
    }
    setHoveredQuote(null);
    setCopiedQuote(false);
  }, []);
  const cancelQuoteHoverClose = useCallback(() => {
    if (quoteHoverCloseTimerRef.current !== null) {
      clearTimeout(quoteHoverCloseTimerRef.current);
      quoteHoverCloseTimerRef.current = null;
    }
  }, []);
  const scheduleQuoteHoverClose = useCallback(() => {
    cancelQuoteHoverClose();
    quoteHoverCloseTimerRef.current = setTimeout(() => {
      quoteHoverCloseTimerRef.current = null;
      setHoveredQuote(null);
      setCopiedQuote(false);
    }, 110);
  }, [cancelQuoteHoverClose]);
  const openHoveredQuote = useCallback(
    (quote: RouterQuote, chipEl: HTMLElement) => {
      cancelQuoteHoverClose();
      const wrap = quotesWrapRef.current;
      if (!wrap) return;
      const anchor = computeQuotePopoverAnchor(
        chipEl.getBoundingClientRect(),
        wrap.getBoundingClientRect(),
      );
      setHoveredQuote(prev => {
        if (prev?.id !== quote.id) setCopiedQuote(false);
        return { id: quote.id, text: quote.text, anchor };
      });
    },
    [cancelQuoteHoverClose],
  );
  const copyHoveredQuote = useCallback(async () => {
    if (!hoveredQuote) return;
    const ok = await writeClipboardText(hoveredQuote.text);
    if (ok) {
      setCopiedQuote(true);
      if (quoteCopyResetTimerRef.current !== null) clearTimeout(quoteCopyResetTimerRef.current);
      quoteCopyResetTimerRef.current = setTimeout(() => {
        quoteCopyResetTimerRef.current = null;
        setCopiedQuote(false);
      }, 1500);
    } else {
      useApp.getState().showToast(msg("复制失败"), "error");
    }
  }, [hoveredQuote]);
  useEffect(() => {
    if (!hoveredQuote) return;
    if (!draftQuotes.some(q => q.id === hoveredQuote.id)) clearQuoteHover();
  }, [draftQuotes, hoveredQuote, clearQuoteHover]);
  useEffect(() => () => {
    if (quoteHoverCloseTimerRef.current !== null) clearTimeout(quoteHoverCloseTimerRef.current);
    if (quoteCopyResetTimerRef.current !== null) clearTimeout(quoteCopyResetTimerRef.current);
  }, []);

  const attachments = useScheduleAttachments(sectionRef, draftAttachments, updateDraftAttachments);
  const hasDraftText = !!draft.trim() || draftQuotes.length > 0;
  const timed = draftAttachments.length > 0 && scheduleAttachmentsOnly(draft, draftAttachments);
  const hasContent = hasDraftText || (!!draftAttachments.length && !timed && !scheduleOnly);
  const ready = !!prefs.path;
  const bound = prefs.bound;
  const boundTitle = useReferenceTitle(bound);
  const boundAvailable = useReferenceAvailable(bound);
  const selected = entries.find((e) => e.id === report);
  const queuedPrompts = useMemo(() => queue.map(q => q.prompt), [queue]);
  const queuedIds = useMemo(() => queue.map(q => q.id), [queue]);
  const queuedAttachments = useMemo(() => queue.map(q => q.attachments), [queue]);
  const injectedPrompts = useMemo(() => injected.map(q => q.prompt), [injected]);
  const injectedAttachments = useMemo(() => injected.map(q => q.attachments), [injected]);
  const collapsedSignal = useMemo(
    () => (expanded ? { tone: null, pulse: false } : summarizeCollapsedRouter({ busy, entries })),
    [expanded, busy, entries],
  );
  useEffect(() => {
    if (!expanded || !selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (!shouldHandleRouterEscape(event, sectionRef.current, useApp.getState().settingsOpen)) return;
      event.preventDefault();
      useRouter.setState({ report: undefined });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expanded, selected]);
  const toggle = () => {
    useRouter.setState({ expanded: !expanded, report: undefined });
    input.current?.focus();
  };
  const setup = () => useRouter.setState({ setup: true });
  const send = () => {
    if (!ready) return setup();
    if (hasContent && !attachments.pending) void sendRouter(draft);
  };
  const handleQuoteSelection = useCallback((quoted: string) => {
    addDraftQuote(quoted);
    requestAnimationFrame(() => input.current?.focus());
  }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = Math.min(112, el.scrollHeight) + "px";
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [draft, expanded, titlePreview]);
  const submit = !ready ? (
    <button type="button" disabled={!loaded} onClick={setup} className={primary + " h-8"}>
      <IconFolderPlus size={14} />
      {msg("设置工作区")}
    </button>
  ) : (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        disabled={!loaded || !hasContent || attachments.pending}
        onClick={send}
        aria-label={busy ? msg("加入排队") : msg("发送给 Router")}
        title={busy ? msg("加入排队 (Enter)") : msg("发送 (Enter)")}
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-blue text-white transition-[opacity,transform] hover:opacity-90 active:scale-[0.94] disabled:bg-active disabled:text-muted disabled:opacity-100 disabled:active:scale-100"
      >
        <IconSend size={15} />
      </button>
      {busy && (
        <button
          type="button"
          onClick={stopRouter}
          aria-label={msg("停止 Router")}
          title={msg("停止")}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-[background-color,transform] hover:bg-active active:scale-[0.94]"
        >
          <IconStop size={14} />
        </button>
      )}
    </div>
  );
  return (
    <section ref={sectionRef} aria-label={msg("Router 主会话")} data-expanded={expanded}
      data-queued-edit-drop={ready && !titlePreview ? "router-schedule" : undefined}
      onDragOver={ready && !titlePreview ? attachments.onDragOver : undefined}
      onDrop={ready && !titlePreview ? attachments.onDrop : undefined}
      className="router-panel flex min-h-0 min-w-0 flex-col">
      {titlePreview ? <TitlePreview /> : (
        <>
        {expanded && (
          <>
            <header className="flex h-12 shrink-0 items-center gap-1 border-b border-line px-3.5">
              {selected ? (
                <ReportHeader row={selected} />
              ) : (
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-ink transition-colors hover:bg-hover disabled:opacity-50"
                  aria-label={msg("收起 Router")}
                  aria-expanded="true"
                  title={msg("收起 (Esc)")}
                  onClick={toggle}
                >
                  <IconRouter size={18} className="text-ink" />
                  <span className="text-[15px] font-semibold tracking-tight">Router</span>
                  <IconChevronDown size={13} className="text-muted" />
                </button>
              )}
              {!selected && (
                <div className="ml-auto flex items-center gap-1">
                  {ready && (
                    <button
                      type="button"
                      className={action}
                      aria-label={msg("整理最近会话标题")}
                      title={msg("使用当前 Router 模型预览最近 8 个会话的短标题")}
                      disabled={!!busy || !loaded}
                      onClick={() => void previewTitles()}
                    >
                      <IconPencil size={13} />
                      {msg("整理标题")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
                    aria-label={msg("新对话")}
                    title={msg("新对话")}
                    disabled={!!busy}
                    onClick={() => { newRouterConversation(); input.current?.focus(); }}
                  >
                    <IconPlus size={16} />
                  </button>
                </div>
              )}
            </header>
            <Transcript selected={selected} onQuote={handleQuoteSelection} />
          </>
        )}
        {issue && (
          <p role="alert" className="whitespace-pre-line px-4 py-1 text-ui-xs text-danger">
            {issue}
          </p>
        )}
        <div className="router-composer-stack flex shrink-0 flex-col gap-2">
          {ready && (
            <QueuedPromptsDock
              tabId={ROUTER_QUEUE_ID}
              cwd={prefs.path}
              running={!!busy}
              canLaunch={ready && loaded}
              allowImages={chat?.acp?.supportsImages !== false}
              allowFiles
              queueHold={queueHold}
              queuedPrompts={queuedPrompts}
              queuedIds={queuedIds}
              queuedAttachments={queuedAttachments}
              injectedPrompts={injectedPrompts}
              injectedAttachments={injectedAttachments}
              onSteerNow={(index, queueId) => void sendRouterQueuedNow(index, queueId)}
              onUpdate={(index, text, atts, queueId) => updateRouterQueueItem(index, text, atts, queueId)}
              onRemove={(index, queueId) => removeRouterQueueItem(index, queueId)}
              onToast={useApp.getState().showToast}
            />
          )}
          <div className="router-composer composer-card shrink-0 px-3 py-2.5">
            {!!draftAttachments.length && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-x-2 px-1 text-ui-xs text-muted">
                  <span>{timed || scheduleOnly
                    ? msg("定时消息附件仅发送给目标智能体，Router 不会读取。")
                    : msg("图片将发给 Router，确认派发后也会发给目标智能体。")}</span>
                  {!timed && (
                    <label className="flex cursor-pointer items-center gap-1">
                      <input type="checkbox" checked={!!scheduleOnly}
                        onChange={e => useRouter.setState({ scheduleOnly: e.target.checked })} />
                      {msg("仅定时发送")}
                    </label>
                  )}
                </div>
                {attachments.strip}
              </>
            )}
            {attachments.error && <p role="alert" className="text-ui-sm text-danger">{attachments.error}</p>}
            {bound && (
              <div className="mb-2 flex">
                <span className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg py-1 pl-2 pr-1 text-ui-xs ${
                  boundAvailable ? "bg-blue-soft" : "bg-surface text-muted"
                }`}>
                  {boundAvailable ? (
                    <IconTarget size={13} active className="shrink-0 text-blue" />
                  ) : (
                    <IconAlertCircle size={13} className="shrink-0 text-muted" />
                  )}
                  <span className={`shrink-0 font-medium ${boundAvailable ? "text-blue" : "text-muted"}`}>{msg("关联会话")}</span>
                  <button
                    type="button"
                    className={`min-w-0 truncate hover:underline ${boundAvailable ? "text-ink" : "text-muted line-through decoration-muted/60"}`}
                    title={
                      (boundAvailable ? (boundTitle || msg("查看会话")) : msg("暂时找不到原会话，可能已被移除")) +
                      " · " +
                      harnessLabel(bound.harness) +
                      " · " +
                      bound.cwd
                    }
                    onClick={() => void openReference(bound)}
                  >
                    {boundTitle}
                  </button>
                  <button
                    type="button"
                    className="shrink-0 rounded-md p-0.5 text-muted transition-colors hover:bg-hover hover:text-ink"
                    disabled={!!busy}
                    onClick={() => configure({ bound: undefined })}
                    aria-label={msg("取消发送目标")}
                    title={msg("取消发送目标")}
                  >
                    <IconX size={11} />
                  </button>
                </span>
              </div>
            )}
            {draftQuotes.length > 0 && (
              <div
                ref={quotesWrapRef}
                className="relative mb-2 flex flex-wrap items-center gap-1.5 text-prose"
                aria-label={msg("已引用内容")}
              >
                {hoveredQuote && (
                  <QuoteHoverPopover
                    text={hoveredQuote.text}
                    anchor={hoveredQuote.anchor}
                    copied={copiedQuote}
                    onCopy={() => void copyHoveredQuote()}
                    onRemove={() => {
                      removeDraftQuote(hoveredQuote.id);
                      clearQuoteHover();
                    }}
                    onMouseEnter={cancelQuoteHoverClose}
                    onMouseLeave={scheduleQuoteHoverClose}
                  />
                )}
                {draftQuotes.map((quote) => (
                  <QuoteChip
                    key={quote.id}
                    quoteId={quote.id}
                    text={quote.text}
                    className="mx-0 cursor-default select-none"
                    onMouseEnter={(event) => openHoveredQuote(quote, event.currentTarget)}
                    onMouseLeave={scheduleQuoteHoverClose}
                  />
                ))}
              </div>
            )}
            <div className="flex items-end gap-2">
              {!expanded && (
                <button
                  type="button"
                  className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-ink transition-colors hover:bg-hover disabled:opacity-50"
                  aria-label={msg("展开 Router")}
                  aria-expanded="false"
                  title={
                    collapsedSignal.labelKey
                      ? `${msg("展开 Router 对话")} · ${msg(collapsedSignal.labelKey)}`
                      : msg("展开 Router 对话")
                  }
                  onClick={toggle}
                >
                  <IconRouter size={17} className="text-ink" />
                  <span className="text-ui font-semibold tracking-tight">Router</span>
                  <IconChevronDown size={12} className="rotate-180 text-muted" />
                  {collapsedSignal.tone && (
                    <span
                      className={
                        "size-1.5 rounded-full " +
                        (collapsedSignal.tone === "pending"
                          ? "bg-warn"
                          : collapsedSignal.tone === "error"
                            ? "bg-danger"
                            : "bg-blue") +
                        (collapsedSignal.pulse ? " pulse-dot" : "")
                      }
                    />
                  )}
                </button>
              )}
              <textarea
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                ref={input}
                id="router-message"
                onPaste={ready ? attachments.onPaste : undefined}
                rows={1}
                value={draft}
                aria-label={msg("给 Router 发消息")}
                className="min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-[length:var(--ui-size)] leading-5 text-ink outline-none placeholder:text-subtle"
                placeholder={
                  busy ? msg("输入后续消息，按 Enter 加入排队…") : bound ? msg("询问此会话的进度，或交代下一步…") : expanded ? msg("询问进度，或安排新任务…") : msg("查找会话、询问进度，或安排新任务…")
                }
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
                onChange={(e) => useRouter.setState({ draft: e.target.value })}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === "Backspace" && !draft && draftQuotes.length > 0) {
                    e.preventDefault();
                    removeDraftQuote(draftQuotes[draftQuotes.length - 1].id);
                    return;
                  }
                  if (e.key === "Escape" && expanded) {
                    e.preventDefault();
                    if (selected) useRouter.setState({ report: undefined });
                    else toggle();
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              {!expanded && submit}
            </div>
            {expanded && (
              <div className="router-model-bar mt-2 flex min-w-0 items-center gap-1">
                <ModelPicker />
                <span className="flex-1" />
                {ready && attachments.picker}
                {submit}
              </div>
            )}
          </div>
        </div>
        </>
      )}
    </section>
  );
}
