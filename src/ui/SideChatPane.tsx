import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type MouseEvent } from "react";
import { canLaunchTab, rejectsSideChatImages, sideChatProcessId, tabUnavailableReason, sideChatOptions, sideChatPermissionOptions, useApp, type SideChatQuote, type SideChatThread, type TabState } from "../app-store";
import { bridge } from "../bridge";
import { harnessLabel, hasCapability, isAcp } from "../harness";
import { confirmCodexFullAccess } from "../codex";
import { findAcpConfigOption } from "../chat/acp-thought";
import { attachmentDisplayLabel, resolveComposerSubmitMode, type AttachmentItem } from "../chat/composer-model";
import { collectPromptHistory, stepSideChatHistory } from "../chat/input-history";
import {
  rememberHydratedAttachments,
  sideChatUndoKey,
  sideChatUndoRegistry,
  type ComposerEditSource,
} from "../chat/composer-undo";
import {
  isHistoryInputType,
  isRedoShortcut,
  isUndoRedoShortcut,
  isUndoShortcut,
} from "./composer-editor";
import { isInterruptedUserText } from "../chat/reducer";
import type { Block, Item } from "../chat/types";
import { formatSeconds } from "../format";
import { msg } from "../locale";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconImage,
  IconMaximize,
  IconMinimize,
  IconPanelRight,
  IconPaperclip,
  IconPlus,
  IconSend,
  IconSideChat,
  IconStop,
  IconTrash,
  IconX,
} from "./Icons";
import { extractClipboardImageFiles } from "./image-files";
import { FileTypeBadge } from "./FileTypeBadge";
import { FileDropHint, fileDropZoneTone } from "./FileDropHint";
import { fileDropHandler } from "./file-drag";
import { MediaLightbox, VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";
import { ThinkingContent } from "./ThinkingContent";
import { Markdown } from "./Markdown";
import { BackgroundTasks, TaskNotice } from "./BackgroundTasks";
import { SideChatPermissionDock } from "./PermissionDock";
import { QueuedPromptsDock } from "./QueuedPromptsDock";
import { ComposerWeather } from "./ComposerWeather";
import { formatEffortLabel, UnifiedModelEffortPill } from "./ModelEffortPill";
import { AcpOptionPill } from "./AcpOptionPill";
import { PillMenu, PILL_TRIGGER_CLASS } from "./PillMenu";
import { PERMISSION_MODE_META, PermissionModeIcon, permissionModeTone } from "./PermissionModeIcon";
import { ChatFindBar, useChatFind } from "./MessageList";
import { ToolRow } from "./ToolRow";
import { TurnPlanCard } from "./TurnPlanCard";
import { UserBubbleContent } from "./UserBubbleContent";
import { writeClipboardText } from "./clipboard";
import {
  QuoteChip,
  QuoteHoverPopover,
  computeQuotePopoverAnchor,
  type QuotePopoverAnchor,
} from "./QuoteChip";
import { attachSideChatFiles, buildSideChatDraftMediaItems, hasSideChatSendContent } from "./side-chat-attachments";
import {
  hasVisibleAssistantOutput,
  resolveSideChatLiveStatus,
  turnHasAssistantBefore,
  turnHasAssistantTextBefore,
  turnHasDeniedToolBefore,
} from "./side-chat-state";

function displaySideChatTitle(title: string): string {
  if (title === "侧边聊天") return msg("侧边聊天");
  const numbered = /^侧边聊天 (\d+)$/.exec(title);
  if (numbered) return msg("侧边聊天 {count}", { count: Number(numbered[1]) });
  return title;
}

export function SideChatPermissionPill({ tab, thread }: { tab: TabState; thread: SideChatThread }) {
  const harnessCatalog = useApp(state => state.harnessCatalog);
  const permission = sideChatPermissionOptions({ harnessCatalog }, tab, thread);
  const choose = (value: string) => useApp.getState().setSidePermission(tab.id, thread.id, value);
  const starting = thread.chat.status === "starting";
  const busy =
    starting ||
    thread.chat.status === "running" ||
    thread.chat.pending.length > 0 ||
    (thread.injectedPrompts?.length ?? 0) > 0;
  if (isAcp(tab.harness)) {
    if (!permission.modeOption?.options.length) return null;
    const locked = starting || (thread.live && (!thread.acpReady || (busy && (tab.harness === "codex" || permission.turbo))));
    return <AcpOptionPill
      harness={tab.harness}
      option={permission.modeOption}
      value={permission.value}
      includeTurbo={tab.harness === "antigravity" && !busy}
      disabled={locked}
      busy={thread.switchingPermission}
      title={locked ? msg("当前轮次结束后可切换权限模式") : undefined}
      onChange={async value => {
        if (tab.harness === "codex" && value === "full" && !await confirmCodexFullAccess(false)) return;
        await choose(value);
      }}
    />;
  }
  const selected = PERMISSION_MODE_META.find(item => item.value === permission.claudeMode)!;
  return <PillMenu
    icon={<PermissionModeIcon mode={selected.value} size={14} />}
    label={selected.label}
    value={selected.value}
    title={selected.description}
    options={PERMISSION_MODE_META.map(item => ({ ...item, icon: <PermissionModeIcon mode={item.value} size={16} /> }))}
    disabled={starting || thread.switchingPermission}
    triggerClassName={`${PILL_TRIGGER_CLASS} min-w-0 max-w-[120px] whitespace-nowrap transition-colors hover:bg-hover ${permissionModeTone(selected.value)}`}
    onChange={value => void choose(value)}
  />;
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
  const sessionOptions = thread.live || thread.acpSessionId ? thread.chat.acp?.configOptions : undefined;
  const sessionModel = findAcpConfigOption(sessionOptions, "model")?.currentValue || undefined;
  const sessionThought = findAcpConfigOption(sessionOptions, "thought_level");
  const selectedModel = thread.model ?? sessionModel;
  const sameSessionModel = !thread.model || thread.model === sessionModel;
  const discoveredCatalog = tab.harness === "kimi" || tab.harness === "pi" || tab.harness === "opencode";
  const visibleEfforts = discoveredCatalog && sameSessionModel && sessionThought?.options.length
    ? sessionThought.options : efforts;

  if (models.length === 0 && visibleEfforts.length === 0) return null;

  const mainModelName =
    models.find((m) => m.value === mainModel)?.name ??
    (mainModel && mainModel !== "default" ? mainModel : undefined);
  const selectedModelName = selectedModel
    ? (models.find((m) => m.value === selectedModel)?.name ?? selectedModel)
    : undefined;
  const modelLabel =
    selectedModelName ?? mainModelName ?? (models.length > 0 ? msg("跟随主会话") : harnessLabel(tab.harness));

  const modelOptions =
    models.length > 0
      ? [
          {
            value: "",
            label: msg("跟随主会话"),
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
  const selectedEffort = thread.effort ?? (sameSessionModel ? sessionThought?.currentValue || effort : effort);
  const currentEffort = visibleEfforts.find((item) => item.value === selectedEffort);
  const effortLabel = currentEffort && formatEffortLabel(currentEffort.value, currentEffort.name);
  const effortOptions =
    visibleEfforts.length > 0
      ? [
          {
            value: "",
            label: msg("自动"),
            headerLabel: autoEffortLabel ? msg("自动 · {effort}", { effort: autoEffortLabel }) : msg("自动"),
            description: autoEffortLabel
              ? msg("跟随主会话（当前：{effort}）", { effort: autoEffortLabel })
              : msg("使用模型默认思考强度"),
          },
          ...visibleEfforts.map((e) => ({
            value: e.value,
            label: formatEffortLabel(e.value, e.name),
            ...("description" in e && typeof e.description === "string" && e.description
              ? { description: e.description }
              : {}),
          })),
        ]
      : [];

  const baseTitle = !selectedModel && mainModelName ? msg("跟随主会话 · {model}", { model: mainModelName }) : modelLabel;
  const withEffortTitle = effortLabel ? `${baseTitle} · ${effortLabel}` : baseTitle;
  const triggerTitle = locked
    ? msg("{title}（Claude 思考强度在启动时确定，清空后可重新选择）", { title: withEffortTitle })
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
      onEffortChange={visibleEfforts.length > 0 && !locked ? (value) => choose("effort", value) : undefined}
      onEffortReset={visibleEfforts.length > 0 && !locked ? () => choose("effort", "") : undefined}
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
  draggingOver = false,
}: {
  tab: TabState;
  threadId?: string;
  fullscreen?: boolean;
  autoFullscreen?: boolean;
  draggingOver?: boolean;
}) {
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const canLaunch = useApp(state => canLaunchTab(state, tab) && hasCapability(tab.harness, "chat.side"));
  const unavailableReason = useApp(state => tabUnavailableReason(state, tab)) || msg("不支持侧边会话");
  const {
    setSideChatDraft,
    applySideChatHistory,
    applySideChatUndoSnapshot,
    removeSideChatQuote,
    addSideChatAttachments,
    removeSideChatAttachment,
    sendSideChat,
    updateSideChatQueuedPrompt,
    removeSideChatQueuedPrompt,
    sendSideChatQueuedNow,
    stopSideChat,
    showToast,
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
  const quotes = activeThread?.quotes ?? [];
  const attachments = activeThread?.attachments ?? [];
  const queuedPrompts = activeThread?.queuedPrompts ?? [];
  const queuedIds = activeThread?.queuedIds;
  const queuedImages = activeThread?.queuedImages;
  const queuedAttachments = activeThread?.queuedAttachments;
  const injectedPrompts = activeThread?.injectedPrompts ?? [];
  const injectedImages = activeThread?.injectedImages;
  const injectedAttachments = activeThread?.injectedAttachments;
  const hasInjected = injectedPrompts.length > 0;
  const focusSeq = activeThread?.focusSeq ?? 0;
  const status = activeThread?.chat.status ?? "idle";
  const running = status === "running" || status === "starting" || hasInjected;
  const blocked = (activeThread?.chat.pending.length ?? 0) > 0;
  const supportsImages = !rejectsSideChatImages(tab, activeThread);
  const supportsFiles = hasCapability(tab.harness, "chat.files");
  const supportsAttachments = supportsFiles || supportsImages;
  const uploadLabel = supportsFiles
    ? (supportsImages ? msg("上传文件或图片") : msg("上传文件"))
    : msg("上传图片");
  const attachmentIssue = !supportsImages && attachments.some((att) => att.kind === "image")
    ? msg("此运行环境不支持图片")
    : !supportsFiles && attachments.some((att) => att.kind !== "image")
      ? msg("此运行环境不支持文件引用")
      : null;
  const hasSendContent = hasSideChatSendContent(draft, quotes.length, attachments.length);
  const submitMode = resolveComposerSubmitMode({
    running,
    blocked,
    canLaunch: Boolean(canLaunch && !activeThread?.switchingPermission && !attachmentIssue),
    hasDraft: draft.trim().length > 0 || quotes.length > 0,
    hasAttachments: attachments.length > 0,
    hasImages: attachments.some((att) => att.kind === "image"),
    isBtw: false,
  });
  const canSend = submitMode === "send" || submitMode === "queue";
  const softDisabled =
    Boolean(attachmentIssue) ||
    (submitMode === "disabled" && hasSendContent && (!canLaunch || blocked));
  const liveStatus = resolveSideChatLiveStatus(activeThread?.chat, hasInjected);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastMeasuredRef = useRef<{ tabId: string; threadId: string; draft: string }>({
    tabId: "",
    threadId: "",
    draft: "",
  });
  const quotesWrapRef = useRef<HTMLDivElement>(null);
  const quoteHoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quoteCopyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoveredQuote, setHoveredQuote] = useState<{
    id: string;
    text: string;
    anchor: QuotePopoverAnchor;
  } | null>(null);
  const [copiedQuote, setCopiedQuote] = useState(false);
  const [previewMediaId, setPreviewMediaId] = useState<string | null>(null);
  const draftPreviewItems = useMemo(
    () => buildSideChatDraftMediaItems(attachments),
    [attachments],
  );
  const draftPreviewIndex = previewMediaId
    ? draftPreviewItems.findIndex((item) => item.id === previewMediaId)
    : -1;
  const ime = useImeGuard();
  const sideChatHistory = activeThread?.sideChatHistory ?? null;
  const historyBrowsePassRef = useRef(false);
  const pendingSideInputSourceRef = useRef<ComposerEditSource>("input");
  const skipSideExternalUndoRef = useRef(false);
  const pendingSideSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const lastTrackedSideStateRef = useRef<{
    key: string;
    draft: string;
    attachmentIds: string;
    quoteIds: string;
  }>({ key: "", draft: "", attachmentIds: "", quoteIds: "" });
  const followOutput = useRef(true);
  const previousThread = useRef(activeThreadId);
  const handledFocusSeqRef = useRef(0);
  const promptHistory = useMemo(() => collectPromptHistory(items), [items]);

  const activeUndoKey = activeThreadId ? sideChatUndoKey(tab.id, activeThreadId) : "";

  const getSideUndoHistory = useCallback(() => {
    rememberHydratedAttachments(attachments);
    const el = textareaRef.current;
    return sideChatUndoRegistry.get(activeUndoKey || `${tab.id}::default`, {
      draft,
      attachments,
      quotes,
      selectionStart: el?.selectionStart ?? draft.length,
      selectionEnd: el?.selectionEnd ?? draft.length,
    });
  }, [activeUndoKey, attachments, draft, quotes, tab.id]);

  const performSideChatUndo = useCallback(
    (mode: "undo" | "redo" | "arrowDownRedo"): boolean => {
      if (!activeThreadId) return false;
      const history = getSideUndoHistory();
      const el = textareaRef.current;
      if (el && !history.canUndo() && !history.canRedo()) {
        history.syncCaret({
          draft,
          attachments,
          quotes,
          selectionStart: el.selectionStart ?? draft.length,
          selectionEnd: el.selectionEnd ?? draft.length,
        });
      }
      const target =
        mode === "undo"
          ? history.undo()
          : mode === "arrowDownRedo"
            ? history.redoFromArrowDown()
            : history.redo();
      if (!target) return false;

      historyBrowsePassRef.current = false;
      skipSideExternalUndoRef.current = true;
      pendingSideSelectionRef.current = {
        start: target.selectionStart,
        end: target.selectionEnd,
      };
      applySideChatUndoSnapshot(
        {
          draft: target.draft,
          attachments: target.attachments,
          quotes: target.quotes,
        },
        tab.id,
        activeThreadId,
      );
      return true;
    },
    [
      activeThreadId,
      applySideChatUndoSnapshot,
      attachments,
      draft,
      getSideUndoHistory,
      quotes,
      tab.id,
    ],
  );

  const clearQuoteHover = () => {
    if (quoteHoverCloseTimerRef.current) {
      clearTimeout(quoteHoverCloseTimerRef.current);
      quoteHoverCloseTimerRef.current = null;
    }
    if (quoteCopyResetTimerRef.current) {
      clearTimeout(quoteCopyResetTimerRef.current);
      quoteCopyResetTimerRef.current = null;
    }
    setHoveredQuote(null);
    setCopiedQuote(false);
  };

  const cancelQuoteHoverClose = () => {
    if (quoteHoverCloseTimerRef.current) {
      clearTimeout(quoteHoverCloseTimerRef.current);
      quoteHoverCloseTimerRef.current = null;
    }
  };

  const scheduleQuoteHoverClose = () => {
    cancelQuoteHoverClose();
    quoteHoverCloseTimerRef.current = setTimeout(() => {
      setHoveredQuote(null);
      setCopiedQuote(false);
    }, 150);
  };

  const openHoveredQuote = (quote: SideChatQuote, chipEl: HTMLElement) => {
    const wrapEl = quotesWrapRef.current;
    if (!wrapEl) return;
    cancelQuoteHoverClose();
    if (quoteCopyResetTimerRef.current) {
      clearTimeout(quoteCopyResetTimerRef.current);
      quoteCopyResetTimerRef.current = null;
    }
    const anchor = computeQuotePopoverAnchor(
      chipEl.getBoundingClientRect(),
      wrapEl.getBoundingClientRect(),
    );
    setHoveredQuote({ id: quote.id, text: quote.text, anchor });
    setCopiedQuote(false);
  };

  const copyHoveredQuote = async () => {
    if (!hoveredQuote) return;
    if (await writeClipboardText(hoveredQuote.text)) {
      setCopiedQuote(true);
      if (quoteCopyResetTimerRef.current) clearTimeout(quoteCopyResetTimerRef.current);
      quoteCopyResetTimerRef.current = setTimeout(() => setCopiedQuote(false), 1500);
    }
  };

  useEffect(() => {
    return () => {
      if (quoteHoverCloseTimerRef.current) clearTimeout(quoteHoverCloseTimerRef.current);
      if (quoteCopyResetTimerRef.current) clearTimeout(quoteCopyResetTimerRef.current);
    };
  }, []);

  useEffect(() => {
    clearQuoteHover();
    setPreviewMediaId(null);
  }, [tab.id, activeThreadId]);

  useEffect(() => {
    if (previewMediaId && draftPreviewIndex === -1) {
      setPreviewMediaId(null);
    }
  }, [previewMediaId, draftPreviewIndex]);

  useEffect(() => {
    setHoveredQuote((prev) => {
      if (!prev) return null;
      return quotes.some((quote) => quote.id === prev.id) ? prev : null;
    });
  }, [quotes]);

  useEffect(() => {
    if (previousThread.current === activeThreadId) return;
    previousThread.current = activeThreadId;
    followOutput.current = true;
    historyBrowsePassRef.current = false;
    skipSideExternalUndoRef.current = false;
    pendingSideSelectionRef.current = null;
    handledFocusSeqRef.current = 0;
  }, [tab.id, activeThreadId]);

  useEffect(() => {
    rememberHydratedAttachments(attachments);
    if (!activeUndoKey) return;
    const attachmentIds = attachments.map((a) => a.id).join(",");
    const quoteIds = quotes.map((q) => `${q.id}:${q.text.length}`).join(",");
    const prev = lastTrackedSideStateRef.current;
    lastTrackedSideStateRef.current = {
      key: activeUndoKey,
      draft,
      attachmentIds,
      quoteIds,
    };
    if (prev.key !== activeUndoKey) {
      getSideUndoHistory();
      return;
    }
    if (skipSideExternalUndoRef.current) {
      skipSideExternalUndoRef.current = false;
      return;
    }
    if (prev.attachmentIds !== attachmentIds || prev.quoteIds !== quoteIds) {
      historyBrowsePassRef.current = false;
      const el = textareaRef.current;
      getSideUndoHistory().record(
        {
          draft,
          attachments,
          quotes,
          selectionStart: el?.selectionStart ?? draft.length,
          selectionEnd: el?.selectionEnd ?? draft.length,
        },
        { source: "structural", forceBreak: true },
      );
    }
  }, [activeUndoKey, attachments, draft, getSideUndoHistory, quotes]);

  useEffect(() => {
    const pendingSel = pendingSideSelectionRef.current;
    if (!pendingSel) return;
    pendingSideSelectionRef.current = null;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const maxLen = el.value.length;
    el.setSelectionRange(
      Math.max(0, Math.min(pendingSel.start, maxLen)),
      Math.max(0, Math.min(pendingSel.end, maxLen)),
    );
  }, [draft, attachments, quotes]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onBeforeInput = (event: InputEvent) => {
      if (!isHistoryInputType(event.inputType)) return;
      event.preventDefault();
      performSideChatUndo(event.inputType === "historyUndo" ? "undo" : "redo");
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => {
      el.removeEventListener("beforeinput", onBeforeInput);
    };
  }, [activeUndoKey, performSideChatUndo]);

  useEffect(() => {
    if (!focusSeq || handledFocusSeqRef.current === focusSeq) return;
    handledFocusSeqRef.current = focusSeq;
    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.selectionStart = len;
      el.selectionEnd = len;
    });
    return () => cancelAnimationFrame(raf);
  }, [focusSeq, tab.id, activeThreadId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && followOutput.current) el.scrollTop = el.scrollHeight;
  }, [items, activeThread?.chat.pending.length, tab.id, activeThreadId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prev = lastMeasuredRef.current;
    const sameThread = prev.tabId === tab.id && prev.threadId === activeThreadId;
    lastMeasuredRef.current = { tabId: tab.id, threadId: activeThreadId, draft };
    if (!draft) {
      el.style.height = "";
      return;
    }
    const currentHeight = Number.parseFloat(el.style.height) || 0;
    if (
      sameThread &&
      currentHeight >= 240 &&
      draft.length >= prev.draft.length &&
      draft.startsWith(prev.draft)
    ) {
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft, tab.id, activeThreadId]);

  const handleSend = () => {
    if (attachmentIssue) {
      showToast(attachmentIssue, "warn");
      return;
    }
    if (!canSend) {
      if (!canLaunch && hasSendContent) {
        showToast(unavailableReason, "warn");
      } else if (blocked && hasSendContent && !running) {
        showToast(msg("请先处理当前的确认请求"), "info");
      }
      return;
    }
    followOutput.current = true;
    historyBrowsePassRef.current = false;
    void sendSideChat(undefined, tab.id, activeThreadId);
  };

  const attachFilesToThread = (files: Iterable<string | File>) => {
    if (!activeThreadId) return;
    return attachSideChatFiles({
      files,
      supportsImages,
      supportsFiles,
      onAdd: (items) => addSideChatAttachments(items, tab.id, activeThreadId),
      onToast: showToast,
    });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length === 0) {
      pendingSideInputSourceRef.current = "paste";
      return;
    }
    event.preventDefault();
    void attachFilesToThread(imageFiles);
  };

  const handlePickAttachments = async () => {
    if (!("__TAURI_INTERNALS__" in window)) {
      fileInputRef.current?.click();
      return;
    }
    try {
      await attachFilesToThread(await bridge.pickFiles());
    } catch (error: unknown) {
      const message = error && typeof error === "object" && "message" in error ? error.message : error;
      showToast(msg("无法添加附件：{message}", { message: String(message) }), "error");
    } finally {
      textareaRef.current?.focus();
    }
  };

  const isDragging = Boolean(activeThreadId && draggingOver);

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

  const beforeFindJump = () => {
    followOutput.current = false;
  };
  const chatFind = useChatFind({
    scope: "side_chat",
    scopeKey: `${tab.id}:${activeThreadId ?? ""}`,
    active: true,
    containerRef: scrollRef,
    scrollContainerRef: scrollRef,
    onBeforeJump: beforeFindJump,
  });

  return (
    <div
      data-find-scope="side_chat"
      data-side-chat-drop-tab={tab.id}
      data-side-chat-drop-thread={activeThreadId ?? ""}
      onDrop={activeThreadId ? fileDropHandler(attachFilesToThread) : undefined}
      className="relative flex min-h-0 flex-1 flex-col"
    >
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
          className="absolute right-4 top-2 z-30"
        />
      )}
      {/* Scrollable Message Stream */}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          followOutput.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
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
              <p className="text-[13px] text-muted">{msg("在不打断主对话的情况下随时提问")}</p>
              <p className="text-[11.5px] text-subtle">
                {autoFullscreen ? msg("窗口过窄，工作台已切换为全屏视图") : fullscreen ? msg("双击空白处或点击右上角退出全屏视图") : msg("双击顶栏或空白处可切换全屏视图")}
              </p>
            </div>
          ) : (
            <>
              {items.map((item, index) => (
                <SideChatItem
                  key={item.id}
                  item={item}
                  tabId={tab.id}
                  cwd={tab.cwd}
                  threadId={activeThread?.id}
                  live={index === items.length - 1 && status === "running"}
                  hasAssistant={
                    item.kind === "turn_end" ? turnHasAssistantBefore(items, index) : undefined
                  }
                  hasAssistantText={
                    item.kind === "turn_end" ? turnHasAssistantTextBefore(items, index) : undefined
                  }
                  hasDeniedTool={
                    item.kind === "turn_end" ? turnHasDeniedToolBefore(items, index) : undefined
                  }
                />
              ))}
              {liveStatus && (
                <div
                  aria-live="polite"
                  className="flex items-center gap-1.5 font-mono text-[12px] leading-none tracking-[0.01em]"
                >
                  <span
                    aria-hidden="true"
                    className={`turn-glyph text-[11px] ${liveStatus.waiting ? "text-warn" : "text-muted"}`}
                  >
                    ✦
                  </span>
                  <span className={liveStatus.waiting ? "font-medium text-warn" : "status-shimmer font-medium"}>
                    {liveStatus.label}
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
        {activeThread && (
          <SideChatPermissionDock
            key={`dock:${activeThread.id}`}
            chat={activeThread.chat}
            tabId={tab.id}
            threadId={activeThread.id}
          />
        )}
        {activeThread && <BackgroundTasks key={activeThread.id} chat={activeThread.chat} tabId={tab.id} threadId={activeThread.id} />}
        {activeThread && (
          <QueuedPromptsDock
            tabId={sideChatProcessId(tab.id, activeThread.id)}
            cwd={tab.cwd}
            running={running}
            canLaunch={canLaunch && !activeThread.switchingPermission}
            allowImages={supportsImages}
            allowFiles={supportsFiles}
            queuedPrompts={queuedPrompts}
            queuedIds={queuedIds}
            queuedImages={queuedImages}
            queuedAttachments={queuedAttachments}
            injectedPrompts={injectedPrompts}
            injectedImages={injectedImages}
            injectedAttachments={injectedAttachments}
            onSteerNow={(index, queueId) => void sendSideChatQueuedNow(index, tab.id, activeThreadId, queueId)}
            onUpdate={(index, text, nextAttachments, queueId) =>
              updateSideChatQueuedPrompt(index, text, tab.id, activeThreadId, nextAttachments, queueId)
            }
            onRemove={(index, queueId) => removeSideChatQueuedPrompt(index, tab.id, activeThreadId, queueId)}
            onToast={showToast}
            className="mb-2"
          />
        )}
        {attachmentIssue && (
          <div className="mb-2 flex items-center gap-1.5 rounded-[9px] border border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn">
            <IconAlertCircle size={13} />
            <span>{attachmentIssue}</span>
          </div>
        )}
        <div
          data-file-drop={fileDropZoneTone(isDragging, supportsAttachments)}
          className="composer-card file-drop-zone relative isolate px-4 pb-2 pt-3.5"
        >
          <ComposerWeather quiet={items.length > 0 || quotes.length > 0 || attachments.length > 0 || !canLaunch || running} />
          <FileDropHint
            active={isDragging}
            supportsFiles={supportsFiles}
            supportsImages={supportsImages}
          />
          {attachments.length > 0 && (
            <div className="mb-2.5 flex flex-wrap items-center gap-2">
              {attachments.map((att) => {
                const displayLabel = attachmentDisplayLabel(att);
                if (att.kind === "video") {
                  const previewTitle =
                    att.name && att.name !== displayLabel
                      ? msg("{label} · {name}（点击预览）", { label: displayLabel, name: att.name })
                      : msg("{label}（点击预览）", { label: displayLabel });
                  return (
                    <div key={att.id} className="group relative">
                      <VideoThumbnail
                        src={att.previewUrl}
                        path={att.path}
                        alt={displayLabel}
                        title={previewTitle}
                        playIconSize={18}
                        onClick={() => setPreviewMediaId(att.id)}
                        className="continuous-media h-16 w-16 cursor-pointer rounded-[12px] border border-line transition-opacity hover:opacity-95"
                        badge={
                          <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/75 px-1.5 font-mono text-[10px] leading-[15px] text-white">
                            {att.index}
                          </span>
                        }
                      />
                      <button
                        type="button"
                        aria-label={msg("移除附件")}
                        title={msg("移除附件")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => removeSideChatAttachment(att.id, tab.id, activeThreadId)}
                        className="absolute -right-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-line-strong bg-surface-elevated text-muted opacity-0 shadow-sm transition-[color,background-color,border-color,opacity] hover:border-danger hover:bg-danger hover:text-white focus:opacity-100 group-hover:opacity-100"
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  );
                }
                if (att.kind !== "image") {
                  return (
                    <div key={att.id} className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-[10px] border border-line bg-surface py-1 pl-2.5 pr-1.5 text-ui-sm text-muted">
                      <FileTypeBadge fileName={att.name} inline className="shrink-0 !mr-0" />
                      <span title={att.path ?? att.name} className="min-w-0 max-w-[200px] truncate">{att.name}</span>
                      <button
                        type="button"
                        aria-label={msg("移除附件")}
                        title={msg("移除附件")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => removeSideChatAttachment(att.id, tab.id, activeThreadId)}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                  );
                }
                const canPreviewImage = Boolean(att.data && att.mediaType);
                const previewTitle =
                  att.name && att.name !== displayLabel && att.name !== "图片"
                    ? msg("{label} · {name}（点击预览）", { label: displayLabel, name: att.name })
                    : msg("{label}（点击预览）", { label: displayLabel });
                return (
                  <div key={att.id} className="group relative">
                    <button
                      type="button"
                      disabled={!canPreviewImage}
                      onClick={() => canPreviewImage && setPreviewMediaId(att.id)}
                      title={canPreviewImage ? previewTitle : att.name}
                      aria-label={canPreviewImage ? previewTitle : displayLabel}
                      className="continuous-media relative block h-16 w-16 cursor-zoom-in select-none overflow-hidden rounded-[12px] border border-line bg-surface transition-opacity hover:opacity-95 disabled:cursor-default"
                    >
                      {att.data && att.mediaType ? (
                        <img
                          src={`data:${att.mediaType};base64,${att.data}`}
                          alt={displayLabel}
                          draggable={false}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-1 p-1 text-muted">
                          <IconImage size={18} />
                          <span className="max-w-full truncate text-[10px]">{att.name}</span>
                        </div>
                      )}
                      <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/75 px-1.5 font-mono text-[10px] leading-[15px] text-white">
                        {att.index}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={msg("移除图片")}
                      title={msg("移除图片")}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => removeSideChatAttachment(att.id, tab.id, activeThreadId)}
                      className="absolute -right-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-line-strong bg-surface-elevated text-muted opacity-0 shadow-sm transition-[color,background-color,border-color,opacity] hover:border-danger hover:bg-danger hover:text-white focus:opacity-100 group-hover:opacity-100"
                    >
                      <IconTrash size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {quotes.length > 0 && (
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
                    removeSideChatQuote(hoveredQuote.id, tab.id, activeThreadId);
                    clearQuoteHover();
                  }}
                  onMouseEnter={cancelQuoteHoverClose}
                  onMouseLeave={scheduleQuoteHoverClose}
                />
              )}
              {quotes.map((quote) => (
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
          <textarea
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(event) => {
              const nextText = event.target.value;
              const selStart = event.target.selectionStart ?? nextText.length;
              const selEnd = event.target.selectionEnd ?? nextText.length;
              historyBrowsePassRef.current = false;
              const source = pendingSideInputSourceRef.current;
              pendingSideInputSourceRef.current = "input";
              if (!ime.isComposingRef.current && activeUndoKey) {
                getSideUndoHistory().record(
                  {
                    draft: nextText,
                    attachments,
                    quotes,
                    selectionStart: selStart,
                    selectionEnd: selEnd,
                  },
                  {
                    source,
                    forceBreak: source === "paste" || source === "cut" || source === "structural",
                  },
                );
              }
              setSideChatDraft(nextText, tab.id, activeThreadId);
            }}
            onCut={() => {
              pendingSideInputSourceRef.current = "cut";
            }}
            onPaste={handlePaste}
            onMouseDown={() => {
              historyBrowsePassRef.current = false;
              if (activeUndoKey) getSideUndoHistory().disarmArrowDownRedo();
            }}
            onCompositionStart={() => {
              ime.onCompositionStart();
              historyBrowsePassRef.current = false;
            }}
            onCompositionEnd={(event) => {
              ime.onCompositionEnd();
              const nextText = event.currentTarget.value;
              if (activeUndoKey) {
                getSideUndoHistory().record(
                  {
                    draft: nextText,
                    attachments,
                    quotes,
                    selectionStart: event.currentTarget.selectionStart ?? nextText.length,
                    selectionEnd: event.currentTarget.selectionEnd ?? nextText.length,
                  },
                  { source: "ime" },
                );
              }
            }}
            onKeyDown={(event) => {
              if (ime.isImeEvent(event)) return;
              if (isUndoShortcut(event)) {
                event.preventDefault();
                performSideChatUndo("undo");
                return;
              }
              if (isRedoShortcut(event)) {
                event.preventDefault();
                performSideChatUndo("redo");
                return;
              }
              if (isUndoRedoShortcut(event)) {
                event.preventDefault();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSend();
                return;
              }
              if (event.key === "Backspace" && !draft && quotes.length > 0) {
                event.preventDefault();
                removeSideChatQuote(quotes[quotes.length - 1].id, tab.id, activeThreadId);
                return;
              }
              if (
                event.key === "ArrowLeft" ||
                event.key === "ArrowRight" ||
                event.key === "Home" ||
                event.key === "End" ||
                event.key === "PageUp" ||
                event.key === "PageDown"
              ) {
                historyBrowsePassRef.current = false;
                if (activeUndoKey) getSideUndoHistory().disarmArrowDownRedo();
              }
              if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                const direction = event.key === "ArrowUp" ? "up" : "down";
                const undoHistory = activeUndoKey ? getSideUndoHistory() : null;
                if (direction === "down" && undoHistory?.canRedoOnArrowDown()) {
                  if (performSideChatUndo("arrowDownRedo")) {
                    event.preventDefault();
                    return;
                  }
                }
                if (direction === "up") {
                  undoHistory?.disarmArrowDownRedo();
                }

                const el = event.currentTarget;
                const selStart = el.selectionStart ?? 0;
                const selEnd = el.selectionEnd ?? el.value.length;
                if (selStart !== selEnd) {
                  historyBrowsePassRef.current = false;
                  return;
                }
                const canFastPass =
                  sideChatHistory !== null && historyBrowsePassRef.current;
                const onEdgeLine =
                  canFastPass ||
                  (direction === "up"
                    ? !el.value.slice(0, selStart).includes("\n")
                    : !el.value.slice(selEnd).includes("\n"));

                if (onEdgeLine && (direction === "up" || sideChatHistory !== null)) {
                  const next = stepSideChatHistory(
                    promptHistory,
                    sideChatHistory,
                    { draft, attachments, quotes },
                    direction,
                  );
                  if (next) {
                    event.preventDefault();
                    historyBrowsePassRef.current = next.history !== null;
                    skipSideExternalUndoRef.current = true;
                    if (activeUndoKey) {
                      sideChatUndoRegistry.onHistoryStep(
                        activeUndoKey,
                        {
                          draft: next.draft.draft,
                          attachments: next.draft.attachments,
                          quotes: next.draft.quotes,
                          selectionStart: next.draft.draft.length,
                          selectionEnd: next.draft.draft.length,
                        },
                        next.history !== null,
                        sideChatHistory !== null,
                      );
                    }
                    pendingSideSelectionRef.current = {
                      start: next.draft.draft.length,
                      end: next.draft.draft.length,
                    };
                    applySideChatHistory(next.draft, next.history, tab.id, activeThreadId);
                    return;
                  }
                }
                historyBrowsePassRef.current = false;
              }
            }}
            placeholder={
              quotes.length > 0
                ? msg("针对引用内容提问…")
                : running
                  ? msg("输入后续消息，按 Enter 加入排队…")
                  : msg("随时提问…")
            }
            className="block max-h-[240px] min-h-[24px] w-full resize-none bg-transparent p-0 text-prose leading-[1.6] text-ink outline-none placeholder:text-subtle"
          />
          <input
            ref={fileInputRef}
            type="file"
            accept={supportsFiles ? undefined : "image/*"}
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files?.length) {
                void attachFilesToThread(event.target.files);
              }
              event.target.value = "";
              textareaRef.current?.focus();
            }}
          />
          <div className="file-drop-yield mt-3.5 flex items-center justify-between gap-x-2">
            <div className="-ml-1.5 flex min-w-0 flex-1 items-center gap-0.5">
              <button
                type="button"
                disabled={!supportsAttachments || !activeThreadId}
                onClick={() => void handlePickAttachments()}
                title={supportsAttachments ? uploadLabel : msg("此运行环境不支持附件")}
                aria-label={uploadLabel}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted"
              >
                <IconPaperclip size={15} />
              </button>
              {activeThread && <SideChatPermissionPill tab={tab} thread={activeThread} />}
              {activeThread && <SideChoices tab={tab} thread={activeThread} busy={running || Boolean(activeThread.switchingPermission)} />}
            </div>
            <div className="-mr-1.5 flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={!canSend && !softDisabled}
                aria-disabled={softDisabled ? true : undefined}
                onClick={handleSend}
                title={
                  attachmentIssue
                    ? attachmentIssue
                    : !canLaunch
                      ? unavailableReason
                      : blocked && !running
                        ? msg("请先处理当前的确认请求")
                        : running
                          ? msg("加入排队 (Enter)")
                          : msg("发送 (Enter)")
                }
                aria-label={running ? msg("加入排队") : msg("发送")}
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color,opacity,transform] ${
                  softDisabled
                    ? "bg-hover text-subtle"
                    : "bg-accent text-accent-ink hover:opacity-90 active:scale-[0.94] disabled:bg-hover disabled:text-subtle disabled:opacity-100 disabled:active:scale-100"
                }`}
              >
                <IconSend size={15} />
              </button>
              {running && (
                <button
                  type="button"
                  onClick={() => void stopSideChat(tab.id, activeThreadId)}
                  title={msg("停止")}
                  aria-label={msg("停止侧边聊天")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-[background-color,transform] hover:bg-active active:scale-[0.94]"
                >
                  <IconStop size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {draftPreviewIndex >= 0 && (
        <MediaLightbox
          items={draftPreviewItems}
          index={draftPreviewIndex}
          onChangeIndex={(nextIdx) => {
            const target = draftPreviewItems[nextIdx];
            if (target) setPreviewMediaId(target.id);
          }}
          onClose={() => setPreviewMediaId(null)}
          cwd={tab.cwd}
        />
      )}
    </div>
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
  const sessionAliases = useApp((state) => state.workspace.sessionAliases);
  const {
    closeSideChat,
    setSideChatFullscreen,
    toggleSideChatFullscreen,
    createSideChatThread,
    selectSideChatThread,
    closeSideChatThread,
  } = useApp.getState();

  const threads = sideChat?.threads ?? [];
  const activeThread =
    threads.find((thread) => thread.id === sideChat?.activeId) ?? threads[0] ?? null;

  const activeThreadId = activeThread?.id;

  const firstPrompt = tab.chat.items.find((item) => item.kind === "user");
  const sessionKey = tab.chat.sessionId ?? tab.id;
  const alias = sessionAliases[sessionKey];
  const rawMainTitle =
    alias ??
    tab.title ??
    (firstPrompt?.kind === "user" && firstPrompt.text ? firstPrompt.text.slice(0, 40) : "");
  const mainTitle =
    alias !== undefined ? alias : !rawMainTitle || rawMainTitle === "新会话" ? msg("新会话") : rawMainTitle;

  const handleHeaderDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, [role='tab']")) return;
    toggleSideChatFullscreen(tab.id);
  };

  const containerClass = fullscreen
    ? "flex h-full min-h-0 flex-1 flex-col bg-canvas"
    : "flex h-full min-h-0 w-[min(440px,45%)] min-w-[320px] shrink-0 flex-col border-l border-line bg-canvas";

  return (
    <aside data-find-scope="side_chat" aria-label={msg("侧边聊天")} className={containerClass}>
      {/* Top Bar */}
      <div
        onDoubleClick={handleHeaderDoubleClick}
        className="flex h-12 shrink-0 items-center gap-1.5 border-b border-line/70 px-3"
      >

        {fullscreen && (
          <>
            <button
              type="button"
              onClick={() => setSideChatFullscreen(false, tab.id)}
              title={msg("返回分屏视图 · {title}", { title: mainTitle })}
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
          aria-label={msg("侧边聊天标签")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {threads.map((thread) => {
            const isActive = thread.id === activeThreadId;
            const threadPending = thread.chat.pending.length > 0;
            const threadRunning =
              thread.chat.status === "running" ||
              thread.chat.status === "starting" ||
              (thread.injectedPrompts?.length ?? 0) > 0;
            const threadTitle = displaySideChatTitle(thread.title);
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
                title={threadTitle}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-[12.5px] transition-colors ${
                  isActive
                    ? "bg-active font-medium text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconSideChat size={13} className="shrink-0 opacity-80" />
                <span className="max-w-[140px] truncate">{threadTitle}</span>
                {threadPending ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-label={msg("待确认")} />
                ) : threadRunning ? (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} />
                ) : null}
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeSideChatThread(thread.id, tab.id);
                  }}
                  title={msg("关闭标签")}
                  aria-label={msg("关闭 {title}", { title: threadTitle })}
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
            title={msg("新建侧边聊天")}
            aria-label={msg("新建侧边聊天")}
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
            title={msg("退出全屏视图（也可双击顶栏切换）")}
            aria-label={msg("退出全屏")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconMinimize size={14} />
          </button>
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => toggleSideChatFullscreen(tab.id)}
              title={msg("全屏视图（也可双击切换）")}
              aria-label={msg("全屏视图")}
              className="flex h-7 w-7 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconMaximize size={14} />
            </button>
            <button
              type="button"
              onClick={() => closeSideChat(tab.id)}
              title={msg("收起侧边聊天")}
              aria-label={msg("收起侧边聊天")}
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

export function buildSideChatMediaItems(item: Extract<Item, { kind: "user" }>): MediaPreviewItem[] {
  const imageAttachmentById = new Map<string, AttachmentItem>();
  for (const att of item.attachments ?? []) {
    if (att.kind === "image") imageAttachmentById.set(att.id, att);
  }
  const videoAttachments = (item.attachments ?? []).filter((att) => att.kind === "video");
  return [
    ...item.images.map((img, idx) => {
      const att = imageAttachmentById.get(img.id);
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
        ...(att?.previewUrl ? { previewUrl: att.previewUrl } : {}),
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
}

export function SideChatUserItem({ item, cwd }: { item: Extract<Item, { kind: "user" }>; cwd?: string }) {
  const [previewMediaIndex, setPreviewMediaIndex] = useState<number | null>(null);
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
  const mediaItems = useMemo<MediaPreviewItem[]>(
    () => buildSideChatMediaItems(item),
    [item],
  );
  const hasSegments = Boolean(item.segments && item.segments.length > 0);
  const hasMedia = item.images.length > 0 || videoAttachments.length > 0 || pillAttachments.length > 0;

  if (!hasMedia && isInterruptedUserText(item.text)) {
    return (
      <div
        data-sidechat-interactive
        className="select-text text-[13px] leading-[1.55] text-muted"
      >
        {msg("用户已取消执行")}
      </div>
    );
  }

  return (
    <div data-sidechat-interactive className="flex flex-col items-end gap-1.5">
      {hasMedia && (
        <div className="flex max-w-[86%] flex-wrap items-end justify-end gap-1.5">
          {item.images.map((image, idx) => (
            <img
              key={image.id}
              src={`data:${image.mediaType};base64,${image.data}`}
              alt=""
              title={msg("双击查看大图")}
              onDoubleClick={() => setPreviewMediaIndex(idx)}
              className="continuous-media max-h-36 max-w-[220px] cursor-zoom-in rounded-[12px] border border-line object-cover transition-opacity hover:opacity-95"
            />
          ))}
          {videoAttachments.map((att, vIdx) => {
            const label = attachmentDisplayLabel(att);
            return (
              <VideoThumbnail
                key={att.id}
                src={att.previewUrl}
                path={att.path}
                alt={label}
                title={
                  att.name && att.name !== label
                    ? msg("{label} · {name}（点击预览）", { label, name: att.name })
                    : msg("{label}（点击预览）", { label })
                }
                playIconSize={20}
                onClick={() => setPreviewMediaIndex(item.images.length + vIdx)}
                className="continuous-media h-24 w-40 cursor-pointer rounded-[12px] border border-line transition-opacity hover:opacity-95"
                badge={
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1.5 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-2 pb-1 pt-3 text-[11px] text-white">
                    <span className="truncate font-medium">{att.name || label}</span>
                    <span className="shrink-0 rounded-full bg-black/65 px-1.5 font-mono text-[10px] leading-[15px]">
                      {att.index}
                    </span>
                  </span>
                }
              />
            );
          })}
          {pillAttachments.map((att) => (
            <span
              key={att.id}
              title={att.path ?? att.name}
              className="inline-flex max-w-full items-center gap-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-1 text-ui-sm text-muted"
            >
              {att.kind === "image" ? (
                <IconImage size={13} className="shrink-0 text-muted" />
              ) : (
                <FileTypeBadge fileName={att.name} inline className="shrink-0 !mr-0" />
              )}
              <span className="max-w-[200px] truncate">{attachmentDisplayLabel(att)}</span>
            </span>
          ))}
        </div>
      )}
      {(hasSegments || item.text) && (
        <div className="max-w-[86%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[16px] bg-user-bubble px-3.5 py-2 text-prose leading-[1.6] text-user-bubble-ink">
          <UserBubbleContent segments={item.segments} text={item.text} />
        </div>
      )}
      {previewMediaIndex !== null && (
        <MediaLightbox
          items={mediaItems}
          index={previewMediaIndex}
          onChangeIndex={setPreviewMediaIndex}
          onClose={() => setPreviewMediaIndex(null)}
          cwd={cwd}
        />
      )}
    </div>
  );
}

function SideChatItem({
  item,
  tabId,
  cwd,
  threadId,
  live,
  hasAssistant = true,
  hasAssistantText = true,
  hasDeniedTool = false,
}: {
  item: Item;
  tabId: string;
  cwd?: string;
  threadId?: string;
  live: boolean;
  hasAssistant?: boolean;
  hasAssistantText?: boolean;
  hasDeniedTool?: boolean;
}) {
  switch (item.kind) {
    case "user":
      return <SideChatUserItem item={item} cwd={cwd} />;
    case "assistant":
      if (!hasVisibleAssistantOutput(item)) return null;
      return (
        <div data-sidechat-interactive className="flex min-w-0 flex-col gap-1.5">
          {item.blocks.map((block, index) => (
            <SideChatBlock
              key={block.kind === "tool" ? `tool:${block.id}` : index}
              block={block}
              tabId={tabId}
              live={live}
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
            {msg("用户已取消执行")}
          </div>
        );
      }
      if (item.isError) {
        return (
          <div data-sidechat-interactive className="font-mono text-[11px] text-subtle">
            <span className="text-danger">{item.text || msg("本轮出错")}</span>
          </div>
        );
      }
      if (!hasAssistantText) {
        return (
          <div data-sidechat-interactive className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            <span className={hasDeniedTool ? "text-warn" : "text-muted"}>
              {hasDeniedTool ? msg("工具调用已拒绝，本轮未生成回复") : msg("未收到模型输出")}
            </span>
            {hasAssistant && (
              <span className="font-mono text-[11px] text-subtle">
                {formatSeconds(item.durationMs)}
              </span>
            )}
          </div>
        );
      }
      return (
        <div data-sidechat-interactive className="font-mono text-[11px] text-subtle">
          <span>{formatSeconds(item.durationMs)}{item.retried && ` · ${msg("本轮已重试")}`}</span>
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

function SideChatBlock({
  block,
  tabId,
  live,
  caret,
}: {
  block: Block;
  tabId: string;
  live: boolean;
  caret: boolean;
}) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  if (block.kind === "text") {
    if (!block.text) return null;
    return (
      <div className={`text-prose ${caret ? "streaming-caret" : ""}`}>
        <Markdown text={block.text} streaming={caret} />
      </div>
    );
  }
  if (block.kind === "thinking") {
    if (block.done && !block.text) return null;
    const open = manualOpen ?? !block.done;
    const showBody = open && block.text.length > 0;
    return (
      <div className="flex flex-col items-start">
        <button
          type="button"
          onClick={() => setManualOpen(!open)}
          className="-ml-2 inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <span className={!block.done ? "status-shimmer font-medium" : undefined}>
            {block.done ? msg("已思考") : msg("思考中")}
          </span>
          {showBody ? (
            <IconChevronDown size={13} className="opacity-70" />
          ) : (
            <IconChevronRight size={13} className="opacity-70" />
          )}
        </button>
        {showBody && <ThinkingContent block={block} caret={caret} variant="side" />}
      </div>
    );
  }
  if (block.kind === "tool") {
    return <ToolRow tool={block} tabId={tabId} />;
  }
  if (block.kind === "plan") {
    return <TurnPlanCard plan={block} live={live} />;
  }
  return null;
}
