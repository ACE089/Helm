import { AcpOptionPill } from "./AcpOptionPill";
import { ScheduleEditor } from "./ScheduleEditor";
import { supportsScheduling, type ScheduleTarget } from "../schedule";
import { scheduleTargetForTab } from "../scheduled-messages";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  bridge,
  type PluginItem,
  type SkillItem,
  type UiMode,
} from "../bridge";
import { msg, useUiLanguage } from "../locale";
import { rejectsImages, acpMissingReason, canLaunchClaude, claudeUnavailableAction, claudeUnavailableReason, useApp, WELCOME_TAB_ID, type TabState } from "../app-store";
import { registerPendingFlush } from "../persistence";
import {
  ACP_TURBO_MODE,
  HARNESSES,
  hasCapability,
  isPluginId,
  supportsCompact,
  acpOptionValueLabel,
  harnessLabel,
  isAcp,
  type HarnessId,
} from "../harness";
import { codexCollaboration, codexMode, confirmCodexFullAccess } from "../codex";
import {
  findAcpConfigOption,
  resolveAcpThoughtChoices,
  resolveEffectiveAcpOptions,
} from "../chat/acp-thought";
import type { AcpConfigOption } from "../bridge/types";
import { getHarnessCatalogEntry } from "../settings";
import type { UserImage } from "../chat/types";
import { isUntouchedNewChat } from "../provider/model-catalog";
import { resolveCatalogModels } from "../provider/model-catalog";
import { SCOPE_LABELS, slashSuggestionsFor, type SlashSuggestion } from "../chat/slash-commands";
import { useSlashCommands } from "./use-slash-commands";
import { collectPromptHistory, stepComposerHistory, type ComposerDraftSnapshot } from "../chat/input-history";
import {
  mainComposerUndoRegistry,
  rememberHydratedAttachments,
  type ComposerCaretPosition,
  type ComposerEditSource,
} from "../chat/composer-undo";
import {
  COMPOSER_DRAFT_CLIPBOARD_MIME,
  clearEditorContentsNative,
  clearRangeNative,
  deletePasteChipNative,
  deleteQuoteChipNative,
  extractSelectedSegments,
  findAdjacentRemovableChipForDeletion,
  insertMentionAtRange,
  insertPasteChipAtRange,
  insertPlainTextAtRange,
  insertSegmentsAtRange,
  isCaretOnVisualEdgeLine,
  isHistoryInputType,
  isRedoShortcut,
  isUndoRedoShortcut,
  isUndoShortcut,
  normalizePastedText,
  parseClipboardDraftSegments,
  parseDomToSegments,
  readComposerCaretPosition,
  reconcilePastedSegments,
  registerPasteText,
  resolvePasteText,
  shouldHandlePlusMenuKey,
  stripOrphanMentions,
} from "./composer-editor";
import {
  findMentionSegmentIndexForElement,
  insertMentionAtSegmentCursor,
  moveMentionToSegmentCursor,
  movePasteToSegmentCursor,
  moveQuoteToSegmentCursor,
  resolveInlineDropTarget,
  startComposerPointerDrag,
  type DropIndicator,
  type ResolvedDropTarget,
} from "./composer-drag";
import {
  attachmentDisplayLabel,
  expandPasteSegment,
  formatQueuedAttachmentSummary,
  hasBtwPrefixInSegments,
  hasDraftSegmentsContent,
  imagesToAttachments,
  inferAttachmentKind,
  matchComposerTrigger,
  normalizeAfterEditorInput,
  normalizeAttachments,
  pasteChipLabel,
  reconcileEditingQueueIndex,
  removePasteSegment,
  removeQuoteSegment,
  resolveComposerPermissionMode,
  resolveComposerSubmitMode,
  segmentsStructurallyEqual,
  segmentsToPlainText,
  prepareDraftForQueue,
  shouldCollapsePastedText,
  textToSegments,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
  type EditingQueueTarget,
} from "../chat/composer-model";
import { ContextUsageTrigger } from "./ContextUsagePopover";
import { ComposerWeather } from "./ComposerWeather";
import { ComposerMascot } from "./ComposerMascot";
import type { MascotCover } from "../mascot/stage";
import { FileTypeBadge } from "./FileTypeBadge";
import { FileDropHint, fileDropZoneTone } from "./FileDropHint";
import { fileDropHandler } from "./file-drag";
import { EFFORT_LABELS, UnifiedModelEffortPill } from "./ModelEffortPill";
import {
  extractClipboardAttachmentFiles,
  extractClipboardImageFiles,
  isImageFile,
  readImageAttachment,
} from "./image-files";
import { MediaLightbox, VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";
import {
  QUEUED_EDIT_DRAG_EVENT,
  QUEUED_EDIT_DROP_EVENT,
  attachQueuedFiles,
  buildQueuedMediaPreviewItems,
  clearQueuedEditDragTarget,
} from "./queued-attachments";
import {
  MENTION_DECK_TINTS,
  MentionDeckBadge,
  MentionDeckChip,
  MentionDeckList,
  MentionDeckOption,
  MentionDeckSectionHeader,
} from "./MentionDeck";
import {
  buildMentionDeckItems,
  extractGitChangedFiles,
  joinWorkspacePath,
  type GitChangedContextFile,
  type MentionDeckItem,
} from "./mention-deck-model";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconArrowRight,
  IconAt,
  IconCheck,
  IconCheckCircle,
  IconClock,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconFileDiff,
  HarnessIcon,
  IconImage,
  IconPaperclip,
  IconPencil,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconSend,
  IconSideChat,
  IconSparkles,
  IconStop,
  IconTrash,
  IconVideo,
  IconX,
} from "./Icons";
import {
  PermissionModeIcon,
  PERMISSION_MODE_META,
  permissionModeTone,
} from "./PermissionModeIcon";
import { PILL_TRIGGER_CLASS, PillMenu, type PillOption } from "./PillMenu";
import { writeClipboardText } from "./clipboard";
import {
  QuoteChipIcon,
  QuoteHoverPopover,
  QuotePreviewText,
  computeQuotePopoverAnchor,
  createQuoteChipDomElement,
  type QuotePopoverAnchor,
} from "./QuoteChip";
import {
  PasteChipIcon,
  PasteHoverPopover,
  createPasteChipDomElement,
} from "./PasteChip";

interface ActiveTrigger {
  kind: "at" | "slash";
  query: string;
  textNode: Text;
  startOffset: number;
  endOffset: number;
}

type HoveredChip =
  | { variant: "mention"; text: string; kind: AttachmentKind; left: number; top: number }
  | { variant: "quote"; quoteId: string; text: string; anchor: QuotePopoverAnchor }
  | { variant: "paste"; pasteId: string; text: string; anchor: QuotePopoverAnchor };

interface ComposerDragState {
  kind: "tray-attachment" | "editor-mention" | "editor-quote" | "editor-paste";
  label: string;
  attachmentKind?: AttachmentKind;
  thumbSrc?: string;
  pointerX: number;
  pointerY: number;
  indicator: DropIndicator | null;
}

const LARGE_DRAFT_SYNC_THRESHOLD = 2000;
const LARGE_DRAFT_SYNC_DEBOUNCE_MS = 80;
const consumedComposerFocusSeqByTab = new Map<string, number>();

function makeLocalId(prefix = "att"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function formatFileSize(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mentionIconSvg(kind: AttachmentKind): string {
  if (kind === "image") {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>';
  }
  if (kind === "video") {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>';
  }
  return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
}

function createMentionChipElement(
  mention: Extract<DraftSegment, { type: "mention" }>,
): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.className = "mention-chip align-baseline";
  chip.dataset.mentionId = mention.attachmentId;
  chip.dataset.attachmentId = mention.attachmentId;
  chip.dataset.label = mention.label;
  if (mention.path) chip.dataset.path = mention.path;
  chip.dataset.kind = mention.kind;

  const iconWrap = document.createElement("span");
  iconWrap.className = "inline-flex shrink-0 items-center opacity-85";
  iconWrap.innerHTML = mentionIconSvg(mention.kind);
  chip.appendChild(iconWrap);

  const labelSpan = document.createElement("span");
  labelSpan.className = "max-w-[180px] truncate";
  labelSpan.textContent = mention.label;
  chip.appendChild(labelSpan);

  return chip;
}

function createQuoteChipElement(
  quote: Extract<DraftSegment, { type: "quote" }>,
): HTMLSpanElement {
  return createQuoteChipDomElement(quote);
}

function createPasteChipElement(
  paste: Extract<DraftSegment, { type: "paste" }>,
): HTMLSpanElement {
  return createPasteChipDomElement(paste);
}

function renderSegmentsToDom(editor: HTMLElement, segments: DraftSegment[]): void {
  editor.innerHTML = "";
  if (segments.length === 0) return;

  const frag = document.createDocumentFragment();
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "text") {
      if (seg.text) {
        frag.appendChild(document.createTextNode(seg.text));
      }
      if (i === segments.length - 1 && seg.text.endsWith("\n")) {
        frag.appendChild(document.createElement("br"));
      }
    } else if (seg.type === "quote") {
      frag.appendChild(createQuoteChipElement(seg));
    } else if (seg.type === "paste") {
      registerPasteText(seg.id, seg.text);
      frag.appendChild(createPasteChipElement(seg));
    } else {
      frag.appendChild(createMentionChipElement(seg));
    }
  }
  editor.appendChild(frag);
}

function hasContentBeforeNode(root: HTMLElement, target: Node): boolean {
  let foundTarget = false;
  const walk = (container: Node): boolean => {
    const children = container.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child === target) {
        foundTarget = true;
        return false;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        if ((child.textContent ?? "").length > 0) return true;
        continue;
      }
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        if (
          el.classList.contains("mention-chip") ||
          el.classList.contains("quote-chip") ||
          el.classList.contains("paste-chip") ||
          el.nodeName === "BR"
        ) {
          return true;
        }
        if (el.contains(target)) {
          return walk(el);
        }
        if (walk(el)) return true;
        if (foundTarget) return false;
      }
    }
    return false;
  };
  return walk(root);
}

function detectEditorTrigger(editor: HTMLElement): ActiveTrigger | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const anchor = sel.anchorNode;
  if (!anchor || !editor.contains(anchor)) return null;

  let textNode: Text | null = null;
  let offset = sel.anchorOffset;
  if (anchor.nodeType === Node.TEXT_NODE) {
    textNode = anchor as Text;
  } else if (anchor.nodeType === Node.ELEMENT_NODE && offset > 0) {
    const prev = anchor.childNodes[offset - 1];
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      textNode = prev as Text;
      offset = (textNode.textContent ?? "").length;
    }
  }
  if (!textNode || offset <= 0) return null;

  const fullText = textNode.textContent ?? "";
  if (offset > fullText.length) offset = fullText.length;
  if (offset <= 0) return null;

  // Scan backward in O(token length) so trigger detection stays O(1) even in 100KB+ text nodes.
  let tokenStart = offset;
  while (tokenStart > 0) {
    const ch = fullText[tokenStart - 1];
    if (ch === "@" || /\s/.test(ch)) break;
    tokenStart -= 1;
  }
  if (tokenStart > 0 && fullText[tokenStart - 1] === "@") {
    const atIndex = tokenStart - 1;
    const prevCh = atIndex > 0 ? fullText[atIndex - 1] : "";
    if (atIndex === 0 || !/[A-Za-z0-9._%+@-]/.test(prevCh)) {
      return {
        kind: "at",
        query: fullText.slice(tokenStart, offset),
        startOffset: atIndex,
        endOffset: offset,
        textNode,
      };
    }
  }

  if (
    fullText[0] === "/" &&
    !/\s/.test(fullText.slice(0, offset)) &&
    !hasContentBeforeNode(editor, textNode)
  ) {
    const matched = matchComposerTrigger(fullText.slice(0, offset), { allowSlash: true });
    if (matched) {
      return {
        ...matched,
        textNode,
      };
    }
  }

  return null;
}

function scheduleSeed(tab: TabState) {
  const { promptText, attachments } = prepareDraftForQueue(
    tab.segments.length ? tab.segments : textToSegments(tab.draft),
    normalizeAttachments(tab.attachments, imagesToAttachments(tab.images)), tab.cwd,
  );
  return { message: promptText, attachments };
}

function KindIcon({ kind, size = 14 }: { kind: AttachmentKind; size?: number }) {
  if (kind === "image") return <IconImage size={size} />;
  if (kind === "video") return <IconVideo size={size} />;
  return <IconFile size={size} />;
}

function QueuedPromptsDock({
  tabId,
  cwd,
  running,
  canLaunch,
  allowImages,
  allowFiles,
  queuedPrompts,
  queuedIds,
  queuedImages,
  queuedAttachments,
  injectedPrompts,
  injectedImages,
  injectedAttachments,
  onSteerNow,
  onUpdate,
  onRemove,
  onToast,
}: {
  tabId: string;
  cwd: string;
  running: boolean;
  canLaunch: boolean;
  allowImages: boolean;
  allowFiles: boolean;
  queuedPrompts: string[];
  queuedIds?: string[];
  queuedImages?: UserImage[][];
  queuedAttachments?: AttachmentItem[][];
  injectedPrompts: string[];
  injectedImages?: UserImage[][];
  injectedAttachments?: AttachmentItem[][];
  onSteerNow: (index: number, queueId?: string) => void;
  onUpdate: (index: number, text: string, attachments: AttachmentItem[], queueId?: string) => void;
  onRemove: (index: number, queueId?: string) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [editing, setEditing] = useState<(EditingQueueTarget & { attachments: AttachmentItem[]; token: number }) | null>(null);
  const [editText, setEditText] = useState("");
  const [editDragOver, setEditDragOver] = useState(false);
  const [preview, setPreview] = useState<{ items: MediaPreviewItem[]; index: number } | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);
  const editTokenRef = useRef(0);
  const attachFilesToEditRef = useRef<(files: Iterable<string | File>) => Promise<void>>(async () => undefined);
  const editIme = useImeGuard();
  const allowUploads = allowImages || allowFiles;
  const uploadLabel = allowFiles && allowImages
    ? msg("上传文件或图片")
    : allowFiles
      ? msg("上传文件")
      : allowImages
        ? msg("上传图片")
        : msg("此运行环境不支持附件");

  const resizeEditArea = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, []);

  useEffect(() => {
    setCollapsed(false);
    editTokenRef.current += 1;
    setEditing(null);
    setEditText("");
    setEditDragOver(false);
    setPreview(null);
  }, [tabId]);

  useEffect(() => {
    if (queuedPrompts.length === 0) {
      setCollapsed(false);
    }
    setEditing((prev) => {
      const next = reconcileEditingQueueIndex(prev, queuedPrompts, queuedIds);
      if (prev && !next) {
        editTokenRef.current += 1;
        setEditText("");
        setEditDragOver(false);
      }
      return next && prev ? { ...next, attachments: prev.attachments, token: prev.token } : null;
    });
  }, [queuedPrompts, queuedIds]);

  useEffect(() => {
    if (editing === null) return;
    const el = editRef.current;
    if (!el) return;
    el.focus();
    resizeEditArea(el);
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editing?.token, resizeEditArea]);

  const itemAttachmentsFor = (index: number): AttachmentItem[] => {
    const structured = queuedAttachments?.[index];
    if (structured !== undefined) return structured;
    const legacyImgs = queuedImages?.[index];
    return legacyImgs && legacyImgs.length > 0 ? imagesToAttachments(legacyImgs) : [];
  };

  const attachFilesToEdit = async (files: Iterable<string | File>) => {
    const token = editing?.token;
    if (!token) return;
    await attachQueuedFiles({
      files,
      supportsImages: allowImages,
      supportsFiles: allowFiles,
      onAdd: (items) => {
        if (editTokenRef.current !== token) return;
        setEditing((prev) =>
          prev && prev.token === token
            ? { ...prev, attachments: normalizeAttachments(prev.attachments, items) }
            : prev,
        );
      },
      onToast,
    });
  };
  attachFilesToEditRef.current = attachFilesToEdit;

  const isEditingAny = editing !== null;
  useEffect(() => {
    if (!isEditingAny) {
      setEditDragOver(false);
      return;
    }
    const el = dockRef.current;
    if (!el) return;
    const onNativeDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: string[] }>).detail?.paths;
      setEditDragOver(false);
      if (paths?.length) {
        void attachFilesToEditRef.current(paths);
      }
    };
    const onNativeDrag = (event: Event) => {
      const dragging = Boolean((event as CustomEvent<{ dragging?: boolean }>).detail?.dragging);
      setEditDragOver(dragging);
    };
    el.addEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
    el.addEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
    return () => {
      el.removeEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
      el.removeEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
      clearQueuedEditDragTarget(el);
      setEditDragOver(false);
    };
  }, [isEditingAny]);

  const handlePickEditFiles = async () => {
    if (!allowUploads || editing === null) {
      if (!allowUploads) onToast(msg("此运行环境不支持附件"), "warn");
      return;
    }
    const inTauri = "__TAURI_INTERNALS__" in window;
    if (!inTauri) {
      editFileInputRef.current?.click();
      return;
    }
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await attachFilesToEdit(paths);
      }
    } catch (error: unknown) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
      onToast(msg("无法添加附件：{message}", { message }), "error");
    } finally {
      editRef.current?.focus();
    }
  };

  const handleEditPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardAttachmentFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void attachFilesToEdit(files);
  };

  const startEdit = (index: number, prompt: string, attachments: AttachmentItem[]) => {
    setCollapsed(false);
    editTokenRef.current += 1;
    setEditing({
      index,
      original: prompt,
      id: queuedIds?.[index],
      attachments: attachments.slice(),
      token: editTokenRef.current,
    });
    setEditText(prompt);
  };

  const cancelEdit = () => {
    editTokenRef.current += 1;
    setEditing(null);
    setEditText("");
    setEditDragOver(false);
  };

  const commitEdit = () => {
    if (editing === null) return;
    editTokenRef.current += 1;
    onUpdate(editing.index, editText, editing.attachments, editing.id);
    setEditing(null);
    setEditText("");
    setEditDragOver(false);
  };

  const handleRemove = (index: number) => {
    const rowId = queuedIds?.[index];
    if (editing !== null) {
      const removingEditedRow = editing.id && rowId ? editing.id === rowId : editing.index === index;
      if (removingEditedRow) {
        editTokenRef.current += 1;
        setEditing(null);
        setEditText("");
        setEditDragOver(false);
      } else if (!editing.id && index < editing.index) {
        setEditing({ ...editing, index: editing.index - 1 });
      }
    }
    onRemove(index, rowId);
  };

  if (queuedPrompts.length === 0 && injectedPrompts.length === 0) return null;

  const helperText = running ? msg("当前回复完成后自动发送") : msg("点击 → 立即发送");

  return (
    <div
      ref={dockRef}
      data-queued-edit-drop={isEditingAny ? tabId : undefined}
      data-file-drop={fileDropZoneTone(editDragOver, allowUploads)}
      onDrop={isEditingAny ? fileDropHandler(attachFilesToEdit) : undefined}
      className="queued-dock file-drop-zone file-drop-bordered relative overflow-hidden rounded-[16px] border border-line bg-surface-2 transition-colors"
    >
      <input
        ref={editFileInputRef}
        type="file"
        multiple
        accept={allowFiles ? undefined : "image/*"}
        hidden
        onChange={(event) => {
          if (event.target.files?.length) {
            void attachFilesToEdit(event.target.files);
          }
          event.target.value = "";
          editRef.current?.focus();
        }}
      />
      {injectedPrompts.length > 0 && (
        <div
          className={`flex flex-col divide-y divide-line/40 ${
            queuedPrompts.length > 0 ? "border-b border-line/60 bg-surface/60" : ""
          }`}
        >
          {injectedPrompts.map((prompt, idx) => {
            const injectedAtts =
              injectedAttachments?.[idx] ??
              (injectedImages?.[idx]?.length ? imagesToAttachments(injectedImages[idx]) : []);
            const summary = formatQueuedAttachmentSummary(injectedAtts, prompt);
            return (
              <div
                key={`injected-${idx}-${prompt.slice(0, 24)}`}
                className="flex items-center gap-2 px-3.5 py-2 text-ui-sm"
              >
                <span className="spinner !h-3 !w-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0 font-medium text-muted">{msg("已发送，等待当前步骤生效：")}</span>
                <span className="min-w-0 flex-1 truncate text-ink" title={summary}>
                  {summary}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {queuedPrompts.length > 0 && (
        <div className="relative">
          <FileDropHint
            active={editDragOver}
            supportsFiles={allowFiles}
            supportsImages={allowImages}
            placement="top"
          />
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            title={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            className={`file-drop-yield group flex w-full items-center justify-between gap-2 px-3.5 text-left transition-colors ${
              collapsed ? "py-2.5" : "pb-1.5 pt-2.5"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-ui font-medium leading-none text-ink">
                {msg("排队消息")}
              </span>
              <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-active/80 px-1.5 text-code-sm font-medium leading-none text-ink/75">
                {queuedPrompts.length}
              </span>
              <span className="truncate text-ui-sm text-muted">{helperText}</span>
            </div>
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors group-hover:bg-hover group-hover:text-ink">
              <IconChevronDown
                size={15}
                className={`transition-transform duration-150 ${collapsed ? "rotate-180" : ""}`}
              />
            </span>
          </button>

          {!collapsed && (
            <div className="max-h-[240px] divide-y divide-line/50 overflow-y-auto pb-2">
              {queuedPrompts.map((prompt, index) => {
                const rowId = queuedIds?.[index];
                const isEditing = editing
                  ? editing.id && rowId
                    ? editing.id === rowId
                    : editing.index === index
                  : false;
                const attachments = isEditing && editing ? editing.attachments : itemAttachmentsFor(index);
                const mediaItems = buildQueuedMediaPreviewItems(attachments);
                const emptyFallback = formatQueuedAttachmentSummary(attachments);
                return (
                  <div
                    key={rowId ?? `${index}-${prompt.slice(0, 24)}`}
                    className="space-y-1.5 px-3.5 py-1.5 transition-colors"
                  >
                    <div className="flex items-start gap-2.5">
                      {isEditing ? (
                        <>
                          <textarea
                            autoCorrect="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            ref={editRef}
                            rows={1}
                            value={editText}
                            onChange={(e) => {
                              setEditText(e.target.value);
                              resizeEditArea(e.target);
                            }}
                            onPaste={handleEditPaste}
                            onCompositionStart={editIme.onCompositionStart}
                            onCompositionEnd={editIme.onCompositionEnd}
                            onKeyDown={(e) => {
                              if (editIme.isImeEvent(e)) return;
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                commitEdit();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                cancelEdit();
                              }
                            }}
                            className="min-w-0 flex-1 resize-none rounded-[8px] border border-line bg-canvas px-2.5 py-1 text-[13.5px] leading-[1.5] text-ink outline-none focus:border-line-strong"
                          />
                          <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                            <button
                              type="button"
                              disabled={!allowUploads}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handlePickEditFiles()}
                              title={uploadLabel}
                              aria-label={uploadLabel}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted"
                            >
                              <IconPaperclip size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={commitEdit}
                              title={msg("保存 (Enter)")}
                              aria-label={msg("保存")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconCheck size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={cancelEdit}
                              title={msg("取消 (Esc)")}
                              aria-label={msg("取消")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconX size={14} />
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div
                            className="line-clamp-3 min-w-0 flex-1 py-[2px] whitespace-pre-wrap break-words text-[13.5px] leading-[22px] text-ink select-text"
                            title={prompt || emptyFallback}
                          >
                            {prompt || emptyFallback}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={!canLaunch}
                              onClick={() => onSteerNow(index, rowId)}
                              title={running ? msg("立即发送到当前会话（将在工具边界或本轮结束后生效）") : msg("立即发送")}
                              aria-label={running ? msg("立即注入当前会话") : msg("立即发送")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconArrowRight size={14.5} />
                            </button>
                            <button
                              type="button"
                              onClick={() => startEdit(index, prompt, attachments)}
                              title={msg("编辑")}
                              aria-label={msg("编辑")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconPencil size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemove(index)}
                              title={msg("删除")}
                              aria-label={msg("删除")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                            >
                              <IconTrash size={14} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    {attachments.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {attachments.map((att) => {
                          const canPreviewImage = att.kind === "image" && Boolean(att.data && att.mediaType);
                          if (canPreviewImage) {
                            const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
                            return (
                              <div key={att.id} className="relative">
                                <img
                                  src={`data:${att.mediaType};base64,${att.data}`}
                                  alt={attachmentDisplayLabel(att)}
                                  title={msg("双击查看大图")}
                                  onDoubleClick={() => {
                                    if (mediaIdx >= 0) setPreview({ items: mediaItems, index: mediaIdx });
                                  }}
                                  className="h-10 w-10 cursor-zoom-in rounded-md border border-line bg-canvas object-cover transition-opacity hover:opacity-90"
                                />
                                {isEditing && (
                                  <button
                                    type="button"
                                    aria-label={msg("移除图片")}
                                    title={msg("移除图片")}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() =>
                                      setEditing((prev) =>
                                        prev
                                          ? { ...prev, attachments: prev.attachments.filter((item) => item.id !== att.id) }
                                          : prev,
                                      )
                                    }
                                    className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm hover:bg-hover hover:text-ink"
                                  >
                                    <IconX size={9} />
                                  </button>
                                )}
                              </div>
                            );
                          }
                          if (att.kind === "video") {
                            const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
                            const label = attachmentDisplayLabel(att);
                            return (
                              <div key={att.id} className="relative">
                                <VideoThumbnail
                                  src={att.previewUrl}
                                  path={att.path}
                                  alt={label}
                                  playIconSize={14}
                                  onDoubleClick={() => {
                                    if (mediaIdx >= 0) setPreview({ items: mediaItems, index: mediaIdx });
                                  }}
                                  title={
                                    att.name && att.name !== label
                                      ? msg("{label} · {name}（双击预览）", { label, name: att.name })
                                      : msg("{label}（双击预览）", { label })
                                  }
                                  className="h-10 w-10 cursor-zoom-in rounded-md border border-line"
                                />
                                {isEditing && (
                                  <button
                                    type="button"
                                    aria-label={msg("移除附件")}
                                    title={msg("移除附件")}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() =>
                                      setEditing((prev) =>
                                        prev
                                          ? { ...prev, attachments: prev.attachments.filter((item) => item.id !== att.id) }
                                          : prev,
                                      )
                                    }
                                    className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm hover:bg-hover hover:text-ink"
                                  >
                                    <IconX size={9} />
                                  </button>
                                )}
                              </div>
                            );
                          }
                          return (
                            <div
                              key={att.id}
                              title={att.path ?? att.name}
                              className="inline-flex max-w-[220px] min-w-0 items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-ui-sm text-muted"
                            >
                              <KindIcon kind={att.kind} size={13} />
                              <span className="min-w-0 truncate text-ink/90">{att.name}</span>
                              {isEditing && (
                                <button
                                  type="button"
                                  aria-label={msg("移除附件")}
                                  title={msg("移除附件")}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() =>
                                    setEditing((prev) =>
                                      prev
                                        ? { ...prev, attachments: prev.attachments.filter((item) => item.id !== att.id) }
                                        : prev,
                                    )
                                  }
                                  className="-mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                                >
                                  <IconX size={10} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {preview && (
        <MediaLightbox
          items={preview.items}
          index={preview.index}
          cwd={cwd}
          onChangeIndex={(index) => setPreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

export function canScheduleInComposer(
  tab: Pick<TabState, "id" | "harness" | "chat">,
): boolean {
  return (
    Boolean(tab.id) &&
    tab.id !== WELCOME_TAB_ID &&
    Boolean(tab.chat.sessionId) &&
    supportsScheduling(tab.harness)
  );
}

export function Composer({
  tab,
  draggingOver = false,
  visible = true,
}: {
  tab: TabState;
  draggingOver?: boolean;
  visible?: boolean;
}) {
  const lang = useUiLanguage();
  const guardEnabled = useApp((state) => state.guardEnabled);
  const claudeReady = useApp(canLaunchClaude);
  const claudeLockReason = useApp(claudeUnavailableReason);
  const claudeAction = useApp(claudeUnavailableAction);
  const acpMissing = useApp((state) => acpMissingReason(state, tab.harness));
  const detectingHarnesses = useApp((state) => state.detectingHarnesses);
  const lastInit = useApp((state) => state.lastInit);
  const initModelCache = useApp((state) => state.initModelCache);
  const provider = useApp((state) => state.provider);
  const extensions = useApp((state) => state.extensions?.cwd === (tab.cwd || null) ? state.extensions : null);
  const harnessCatalog = useApp((state) => state.harnessCatalog);
  const acpDefaults = useApp((state) => state.acpDefaults);
  const harnessStatuses = useApp((state) => state.harnessStatuses);
  const switchingMode = useApp((state) => Boolean(state.switchingModeTabs[tab.id]));
  const {
    send,
    stop,
    updateQueuedPrompt,
    removeQueuedPrompt,
    sendQueuedNow,
    setDraftSegments,
    applyComposerHistory,
    applyComposerUndoSnapshot,
    addAttachments,
    addFilePaths,
    hydrateAttachment,
    removeAttachment,
    refreshExtensions,
    openSideChat,
    showToast,
    setMode,
    setModel,
    setEffort,
    setHarness,
    setAcpConfig,
  } = useApp.getState();

  const editorRef = useRef<HTMLDivElement>(null);
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const suggestionListRef = useRef<HTMLDivElement>(null);
  const mascotCover = useRef<MascotCover | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusRootRef = useRef<HTMLDivElement>(null);
  const plusRootActionsRef = useRef<{ onSelect: () => void }[]>([]);

  const ime = useImeGuard();
  const plusSearchIme = useImeGuard();
  const isPlusSearchImeEvent = plusSearchIme.isImeEvent;
  const isComposingRef = ime.isComposingRef;
  const savedRangeRef = useRef<Range | null>(null);
  const dismissedTriggerRef = useRef<{
    kind: "at" | "slash";
    textNode: Text;
    startOffset: number;
  } | null>(null);
  const lastSyncedTabIdRef = useRef<string>("");
  const lastSegmentsRef = useRef<DraftSegment[]>(tab.segments);
  const lastAttachmentsRef = useRef<AttachmentItem[]>(tab.attachments);
  const pendingInputSourceRef = useRef<ComposerEditSource>("input");
  const skipNextExternalUndoRecordRef = useRef(false);
  const historyBrowsePassRef = useRef(false);
  const suppressInputSyncRef = useRef(false);
  const pendingSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSyncDirtyRef = useRef(false);
  const syncedEditorRef = useRef<HTMLDivElement | null>(null);
  const editorFocusedRef = useRef(false);
  const focusAfterMountRef = useRef(false);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composerDragCleanupRef = useRef<(() => void) | null>(null);
  const composerDragActiveRef = useRef(false);
  const pendingCaretPositionRef = useRef<ComposerCaretPosition | null>(null);
  const pendingCaretAfterSegmentRef = useRef<number | null>(null);
  const pendingTextCaretRef = useRef<{ segmentIndex: number; charOffset: number } | null>(null);

  const [editorEpoch, setEditorEpoch] = useState(0);
  const [showPlaceholder, setShowPlaceholder] = useState(tab.segments.length === 0);
  const [trigger, setTrigger] = useState<ActiveTrigger | null>(null);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [gitChangedFiles, setGitChangedFiles] = useState<GitChangedContextFile[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const [plusOpen, setPlusOpen] = useState(false);
  const [scheduledDraft, setScheduledDraft] = useState<{ source: TabState; target: ScheduleTarget } | null>(null);
  const [plusView, setPlusView] = useState<"root" | "context" | "skills" | "plugins">("root");
  const [plusActiveIndex, setPlusActiveIndex] = useState(0);
  const [contextQuery, setContextQuery] = useState("");
  const [plusContextIndex, setPlusContextIndex] = useState(0);
  const [skillQuery, setSkillQuery] = useState("");
  const [plusSkillIndex, setPlusSkillIndex] = useState(0);
  const [modelOpen, setModelOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);

  const [hoveredChip, setHoveredChip] = useState<HoveredChip | null>(null);
  const [copiedChip, setCopiedChip] = useState(false);
  const [previewMediaId, setPreviewMediaId] = useState<string | null>(null);
  const [composerDrag, setComposerDrag] = useState<ComposerDragState | null>(null);

  const previewableMedia = useMemo<MediaPreviewItem[]>(
    () =>
      tab.attachments
        .filter(
          (att) =>
            (att.kind === "image" && Boolean(att.data && att.mediaType)) ||
            att.kind === "video",
        )
        .map((att) => ({
          id: att.id,
          kind: att.kind === "video" ? ("video" as const) : ("image" as const),
          label: attachmentDisplayLabel(att),
          name: att.name,
          path: att.path,
          size: att.size,
          index: att.index,
          mediaType: att.mediaType,
          data: att.data,
          previewUrl: att.previewUrl,
        })),
    [tab.attachments],
  );
  const previewIndex = previewMediaId
    ? previewableMedia.findIndex((item) => item.id === previewMediaId)
    : -1;

  const models = useMemo(
    () =>
      resolveCatalogModels({
        tabInit: tab.chat.init,
        lastInit,
        initModelCache,
        provider,
        guardEnabled,
      }),
    [tab.chat.init, lastInit, initModelCache, provider, guardEnabled],
  );
  const activeModelValue = tab.model ?? "default";
  const model = models.find((item) => item.value === activeModelValue) ?? models[0];
  const effortLevels = model?.supportedEffortLevels ?? [];
  const acpTab = isAcp(tab.harness);
  const canScheduleCurrentSession = canScheduleInComposer(tab);
  const allowSide = hasCapability(tab.harness, "chat.side");
  const allowFiles = hasCapability(tab.harness, "chat.files");
  const allowImages = !rejectsImages(tab);
  const allowUploads = allowFiles || allowImages;
  const allowCompact = supportsCompact(tab.harness, tab.chat.acp?.commands);
  const acpCatalogEntry = getHarnessCatalogEntry(harnessCatalog, tab.harness, tab.cwd);
  const hasAcpSession = tab.live || Boolean(tab.chat.sessionId);
  const effectiveAcp = useMemo(
    () =>
      acpTab
        ? resolveEffectiveAcpOptions({
            harness: tab.harness,
            live: hasAcpSession,
            liveOptions: tab.chat.acp?.configOptions,
            catalogConfigOptions: acpCatalogEntry?.configOptions,
            modelCapabilities: acpCatalogEntry?.modelCapabilities,
            defaultMode: acpCatalogEntry?.defaultMode,
            defaults: acpDefaults[tab.harness],
          })
        : { options: [], liveHasModel: false, liveHasThought: false, liveHasMode: false },
    [
      acpTab,
      tab.harness,
      hasAcpSession,
      tab.chat.acp?.configOptions,
      acpCatalogEntry?.configOptions,
      acpCatalogEntry?.modelCapabilities,
      acpCatalogEntry?.defaultMode,
      acpDefaults,
      lang,
    ],
  );
  const acpOptions = effectiveAcp.options;
  const selectOptions = acpOptions.filter(option => (!option.type || option.type === "select") &&
    ((option.category ?? option.id) !== "model" || hasCapability(tab.harness, "model.switch")));
  const modeOption = tab.harness === "codex" && !tab.live && !effectiveAcp.liveHasMode
    ? codexMode : findAcpConfigOption(selectOptions, "mode");
  const otherOptions = selectOptions.filter((option) => (option.category ?? option.id) !== "mode").sort((a, b) => {
    const priority = (option: AcpConfigOption) => ({ model: 0, thought_level: 1 } as Record<string, number>)[option.category ?? option.id] ?? 2;
    return priority(a) - priority(b);
  });

  const running =
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.injectedPrompts.length > 0;
  const canLaunch = acpTab ? acpMissing === null : claudeReady;
  const commands = useSlashCommands(tab, visible && canLaunch, guardEnabled, provider?.appliedAtMs);
  const lockReason = acpTab ? acpMissing ?? "" : claudeLockReason;
  const blocked = tab.chat.pending.length > 0;

  const modeValue: UiMode = resolveComposerPermissionMode({
    mode: tab.mode,
    cliMode: tab.chat.cliMode,
    live: tab.live,
  });
  const modeOptions = useMemo<PillOption[]>(
    () =>
      PERMISSION_MODE_META.map((item) => ({
        value: item.value,
        label: item.label,
        description: item.description,
        warn: item.warn,
        icon: <PermissionModeIcon mode={item.value} size={16} />,
      })),
    [lang],
  );
  const modeLabel = modeOptions.find((option) => option.value === modeValue)?.label ?? msg("询问");

  const promptHistory = useMemo(
    () => collectPromptHistory(tab.chat.items),
    [tab.chat.items],
  );

  useEffect(() => {
    setPreviewMediaId(null);
  }, [tab.id]);

  useEffect(() => {
    if (previewMediaId && previewIndex === -1) {
      setPreviewMediaId(null);
    }
  }, [previewMediaId, previewIndex]);

  const placeCaretAtEnd = useCallback((editor: HTMLElement) => {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    savedRangeRef.current = range.cloneRange();
    editor.scrollTop = editor.scrollHeight;
  }, []);

  const restoreEditorFocusAndCaret = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const saved = savedRangeRef.current;
    if (saved && editor.contains(saved.startContainer) && editor.contains(saved.endContainer)) {
      sel.removeAllRanges();
      sel.addRange(saved.cloneRange());
      return;
    }
    placeCaretAtEnd(editor);
  }, [placeCaretAtEnd]);

  const placeCaretAfterSegmentIndex = useCallback(
    (editor: HTMLElement, segments: readonly DraftSegment[], segIndex: number) => {
      const seg = segments[segIndex];
      let domIndex = 0;
      for (let i = 0; i < segIndex && i < segments.length; i += 1) {
        const cur = segments[i];
        if (cur.type !== "text" || cur.text.length > 0) {
          domIndex += 1;
        }
      }
      const child = editor.childNodes[domIndex];
      const sel = window.getSelection();
      if (!seg || !child || !sel) {
        placeCaretAtEnd(editor);
        return;
      }
      const range = document.createRange();
      const nextSeg = segments[segIndex + 1];
      const nextNode = editor.childNodes[domIndex + 1];
      if (
        (seg.type === "mention" || seg.type === "quote" || seg.type === "paste") &&
        nextSeg?.type === "text" &&
        /^[ \u00A0]/.test(nextSeg.text) &&
        nextNode &&
        nextNode.nodeType === Node.TEXT_NODE
      ) {
        range.setStart(nextNode, 1);
        range.collapse(true);
      } else {
        range.setStartAfter(child);
        range.collapse(true);
      }
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
    },
    [placeCaretAtEnd],
  );

  const placeCaretAtTextOffset = useCallback(
    (editor: HTMLElement, segments: readonly DraftSegment[], segIndex: number, charOffset: number) => {
      let domIndex = 0;
      for (let i = 0; i < segIndex && i < segments.length; i += 1) {
        const cur = segments[i];
        if (cur.type !== "text" || cur.text.length > 0) {
          domIndex += 1;
        }
      }
      const child = editor.childNodes[domIndex];
      const sel = window.getSelection();
      if (!child || child.nodeType !== Node.TEXT_NODE || !sel) {
        placeCaretAtEnd(editor);
        return;
      }
      const textNode = child as Text;
      const clamped = Math.max(0, Math.min(charOffset, (textNode.textContent ?? "").length));
      const range = document.createRange();
      range.setStart(textNode, clamped);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
      if (clamped === 0 && segIndex === 0) {
        editor.scrollTop = 0;
      }
    },
    [placeCaretAtEnd],
  );

  const placeCaretBeforeSegmentIndex = useCallback(
    (editor: HTMLElement, segments: readonly DraftSegment[], segIndex: number) => {
      let domIndex = 0;
      for (let i = 0; i < segIndex && i < segments.length; i += 1) {
        const cur = segments[i];
        if (cur.type !== "text" || cur.text.length > 0) {
          domIndex += 1;
        }
      }
      const child = editor.childNodes[domIndex];
      const sel = window.getSelection();
      if (!child || !sel) {
        placeCaretAtEnd(editor);
        return;
      }
      const range = document.createRange();
      range.setStartBefore(child);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
    },
    [placeCaretAtEnd],
  );

  const placeCaretAtPosition = useCallback(
    (
      editor: HTMLElement,
      segments: readonly DraftSegment[],
      caret: ComposerCaretPosition,
    ) => {
      if (caret.kind === "text") {
        placeCaretAtTextOffset(editor, segments, caret.segmentIndex, caret.charOffset);
        return;
      }
      if (caret.kind === "afterSegment") {
        placeCaretAfterSegmentIndex(editor, segments, caret.segmentIndex);
        return;
      }
      if (caret.kind === "beforeSegment") {
        placeCaretBeforeSegmentIndex(editor, segments, caret.segmentIndex);
        return;
      }
      placeCaretAtEnd(editor);
    },
    [
      placeCaretAfterSegmentIndex,
      placeCaretAtEnd,
      placeCaretAtTextOffset,
      placeCaretBeforeSegmentIndex,
    ],
  );

  const getTabUndoHistory = useCallback(() => {
    const state = useApp.getState();
    const liveTab =
      state.tabs[tab.id] ?? (state.welcomeTab.id === tab.id ? state.welcomeTab : tab);
    rememberHydratedAttachments(liveTab.attachments);
    return mainComposerUndoRegistry.get(tab.id, {
      segments: liveTab.segments,
      attachments: liveTab.attachments,
      caret: { kind: "end" },
    });
  }, [tab]);

  const unregisterPendingFlushRef = useRef<(() => void) | null>(null);

  const clearPendingStoreSync = useCallback(() => {
    if (pendingSyncTimerRef.current !== null) {
      clearTimeout(pendingSyncTimerRef.current);
      pendingSyncTimerRef.current = null;
    }
    if (unregisterPendingFlushRef.current) {
      unregisterPendingFlushRef.current();
      unregisterPendingFlushRef.current = null;
    }
    pendingSyncDirtyRef.current = false;
  }, []);

  const flushPendingDomForTab = useCallback(
    (targetTabId: string) => {
      if (!pendingSyncDirtyRef.current && pendingSyncTimerRef.current === null) return;
      clearPendingStoreSync();
      const editor = syncedEditorRef.current ?? editorRef.current;
      if (!editor || !targetTabId || isComposingRef.current) return;
      const state = useApp.getState();
      const liveTab =
        state.tabs[targetTabId] ?? (state.welcomeTab.id === targetTabId ? state.welcomeTab : null);
      if (!liveTab) return;
      const validAttachmentIds = new Set((liveTab.attachments ?? []).map((att) => att.id));
      const rawParsed = parseDomToSegments(editor, lastSegmentsRef.current);
      const orphanCheck = stripOrphanMentions(
        rawParsed,
        validAttachmentIds,
        lastSegmentsRef.current,
      );
      const parsed = normalizeAfterEditorInput(lastSegmentsRef.current, orphanCheck.segments);
      if (!segmentsStructurallyEqual(parsed, liveTab.segments)) {
        rememberHydratedAttachments(liveTab.attachments);
        mainComposerUndoRegistry
          .get(targetTabId, {
            segments: liveTab.segments,
            attachments: liveTab.attachments,
            caret: { kind: "end" },
          })
          .record(
            {
              segments: parsed,
              attachments: liveTab.attachments,
              caret: readComposerCaretPosition(editor, parsed),
            },
            { source: pendingInputSourceRef.current },
          );
        pendingInputSourceRef.current = "input";
        state.setDraftSegments(parsed, targetTabId);
      }
    },
    [clearPendingStoreSync, isComposingRef],
  );
  const flushPendingDomRef = useRef<() => void>(() => {});
  flushPendingDomRef.current = () => {
    const departingTabId = lastSyncedTabIdRef.current || tab.id;
    flushPendingDomForTab(departingTabId);
  };

  // Mount fresh editor hosts on external segment replacements (tab switch, send, history, recall, removeAttachment)
  // so native browser undo/redo never leaks across boundaries.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const isFreshMount = editor !== syncedEditorRef.current;
    if (!isFreshMount && isComposingRef.current) return;

    const focusSeq = tab.composerFocusSeq ?? 0;
    const prevConsumedSeq = consumedComposerFocusSeqByTab.get(tab.id) ?? 0;
    if (focusSeq < prevConsumedSeq) {
      consumedComposerFocusSeqByTab.set(tab.id, focusSeq);
    }
    const effectiveConsumedSeq = focusSeq < prevConsumedSeq ? focusSeq : prevConsumedSeq;
    const canFocusNow = visible && !editor.closest("[inert]");
    let focusRequested = false;
    if (focusSeq > effectiveConsumedSeq && canFocusNow) {
      consumedComposerFocusSeqByTab.set(tab.id, focusSeq);
      if (consumedComposerFocusSeqByTab.size > 256) {
        const oldest = consumedComposerFocusSeqByTab.keys().next().value;
        if (oldest) consumedComposerFocusSeqByTab.delete(oldest);
      }
      focusRequested = true;
      focusAfterMountRef.current = true;
    }

    let focusVerifyRaf: number | null = null;
    const scheduleFocusVerify = () => {
      if (!focusRequested || typeof requestAnimationFrame !== "function") return;
      focusVerifyRaf = requestAnimationFrame(() => {
        if (
          editorRef.current === editor &&
          visible &&
          !editor.closest("[inert]") &&
          document.activeElement !== editor
        ) {
          window.focus?.();
          editor.focus({ preventScroll: true });
          placeCaretAtEnd(editor);
        }
      });
    };

    rememberHydratedAttachments(tab.attachments);

    if (isFreshMount) {
      if (lastSyncedTabIdRef.current && lastSyncedTabIdRef.current !== tab.id) {
        flushPendingDomForTab(lastSyncedTabIdRef.current);
      } else {
        clearPendingStoreSync();
      }
      isComposingRef.current = false;
      syncedEditorRef.current = editor;
      renderSegmentsToDom(editor, tab.segments);
      lastSegmentsRef.current = tab.segments;
      lastAttachmentsRef.current = tab.attachments;
      lastSyncedTabIdRef.current = tab.id;
      getTabUndoHistory();
      setShowPlaceholder(tab.segments.length === 0);
      const shouldFocus = canFocusNow && (focusAfterMountRef.current || editorFocusedRef.current);
      const pendingCaretPos = pendingCaretPositionRef.current;
      const pendingCaretIdx = pendingCaretAfterSegmentRef.current;
      const pendingTextCaret = pendingTextCaretRef.current;
      pendingCaretPositionRef.current = null;
      pendingCaretAfterSegmentRef.current = null;
      pendingTextCaretRef.current = null;
      focusAfterMountRef.current = false;
      if (shouldFocus) {
        if (focusRequested) window.focus?.();
        editor.focus();
        if (pendingCaretPos !== null) {
          placeCaretAtPosition(editor, tab.segments, pendingCaretPos);
        } else if (pendingTextCaret !== null) {
          placeCaretAtTextOffset(
            editor,
            tab.segments,
            pendingTextCaret.segmentIndex,
            pendingTextCaret.charOffset,
          );
        } else if (pendingCaretIdx !== null && pendingCaretIdx >= 0 && pendingCaretIdx < tab.segments.length) {
          placeCaretAfterSegmentIndex(editor, tab.segments, pendingCaretIdx);
        } else {
          placeCaretAtEnd(editor);
        }
        scheduleFocusVerify();
      } else {
        savedRangeRef.current = null;
      }
      dismissedTriggerRef.current = null;
      setTrigger(null);
      setHoveredChip(null);
      return () => {
        if (focusVerifyRaf !== null) cancelAnimationFrame(focusVerifyRaf);
      };
    }

    const tabSwitched = lastSyncedTabIdRef.current !== tab.id;
    const segmentsChanged =
      tab.segments !== lastSegmentsRef.current &&
      !segmentsStructurallyEqual(tab.segments, lastSegmentsRef.current);
    const attachmentsIdentityChanged =
      !tabSwitched &&
      (tab.attachments.length !== lastAttachmentsRef.current.length ||
        tab.attachments.some((att, i) => att.id !== lastAttachmentsRef.current[i]?.id));

    if (tabSwitched || segmentsChanged) {
      if (lastSyncedTabIdRef.current && lastSyncedTabIdRef.current !== tab.id) {
        flushPendingDomForTab(lastSyncedTabIdRef.current);
      } else {
        clearPendingStoreSync();
      }
      if (!tabSwitched) {
        historyBrowsePassRef.current = false;
        if (skipNextExternalUndoRecordRef.current) {
          skipNextExternalUndoRecordRef.current = false;
        } else {
          getTabUndoHistory().record(
            {
              segments: tab.segments,
              attachments: tab.attachments,
              caret: pendingCaretPositionRef.current ?? { kind: "end" },
            },
            { source: "structural", forceBreak: true },
          );
        }
      } else {
        historyBrowsePassRef.current = false;
        skipNextExternalUndoRecordRef.current = false;
      }
      focusAfterMountRef.current = focusAfterMountRef.current || document.activeElement === editor;
      lastSegmentsRef.current = tab.segments;
      lastAttachmentsRef.current = tab.attachments;
      lastSyncedTabIdRef.current = "";
      setEditorEpoch((n) => n + 1);
      return;
    }

    if (attachmentsIdentityChanged) {
      historyBrowsePassRef.current = false;
      if (skipNextExternalUndoRecordRef.current) {
        skipNextExternalUndoRecordRef.current = false;
      } else {
        getTabUndoHistory().record(
          {
            segments: tab.segments,
            attachments: tab.attachments,
            caret: readComposerCaretPosition(editor, tab.segments),
          },
          { source: "structural", forceBreak: true },
        );
      }
    }
    lastSegmentsRef.current = tab.segments;
    lastAttachmentsRef.current = tab.attachments;

    if (focusRequested && canFocusNow) {
      focusAfterMountRef.current = false;
      window.focus?.();
      editor.focus();
      placeCaretAtEnd(editor);
      scheduleFocusVerify();
    }
    return () => {
      if (focusVerifyRaf !== null) cancelAnimationFrame(focusVerifyRaf);
    };
  }, [
    tab.id,
    tab.segments,
    tab.attachments,
    tab.composerFocusSeq,
    editorEpoch,
    visible,
    isComposingRef,
    clearPendingStoreSync,
    flushPendingDomForTab,
    getTabUndoHistory,
    placeCaretAtEnd,
    placeCaretAfterSegmentIndex,
    placeCaretAtPosition,
    placeCaretAtTextOffset,
  ]);

  // Close plus popover when hidden or switching tabs.
  useEffect(() => {
    if (!visible) setPlusOpen(false);
  }, [visible]);

  // Restore editor focus and caret when the native browser file picker is cancelled.
  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const onCancel = () => {
      restoreEditorFocusAndCaret();
    };
    input.addEventListener("cancel", onCancel);
    return () => {
      input.removeEventListener("cancel", onCancel);
    };
  }, [restoreEditorFocusAndCaret]);

  // Close plus popover on outside click / focus shift / Escape and support keyboard navigation in root menu
  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!plusRootRef.current?.contains(target)) {
        setPlusOpen(false);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const root = plusRootRef.current;
      const doc = root?.ownerDocument ?? document;
      const target = event.target as Node | null;
      if (!root || !target || target === doc.body || target === doc.documentElement) return;
      if (root.contains(target) || editorRef.current?.contains(target)) return;
      setPlusOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      const root = plusRootRef.current;
      const doc = root?.ownerDocument ?? document;
      const target = event.target as Node | null;
      const active = doc.activeElement;
      const isBodyOrNull = (node: Node | null) =>
        !node || node === doc.body || node === doc.documentElement;
      const targetInsidePlus = Boolean(root && target && root.contains(target));
      const activeInsidePlus = Boolean(root && active && root.contains(active));
      const targetIsDocumentBody =
        isBodyOrNull(target) && (isBodyOrNull(active) || activeInsidePlus);
      const targetEl =
        target && target.nodeType === 1
          ? (target as HTMLElement)
          : target?.parentElement ?? null;
      const targetInsideEditor = Boolean(editorRef.current && target && editorRef.current.contains(target));
      const targetIsExternalEditable = Boolean(
        targetEl &&
          !targetInsidePlus &&
          !targetInsideEditor &&
          (targetEl.tagName === "INPUT" ||
            targetEl.tagName === "TEXTAREA" ||
            targetEl.isContentEditable ||
            Boolean(
              targetEl.closest?.('input, textarea, [contenteditable="true"], [contenteditable=""]'),
            )),
      );
      let hasOtherVisibleOverlay = false;
      if (root && event.key === "Escape") {
        const overlays = doc.querySelectorAll('[role="menu"], [role="listbox"], [data-sidebar-menu]');
        for (const el of overlays) {
          if (root.contains(el) || el.closest("[inert]")) continue;
          if (el.getClientRects().length > 0) {
            hasOtherVisibleOverlay = true;
            break;
          }
        }
      }
      const isIme =
        isImeComposing(event) ||
        isPlusSearchImeEvent({
          key: event.key,
          keyCode: event.keyCode,
          isComposing: event.isComposing,
          nativeEvent: event,
        });
      if (
        !shouldHandlePlusMenuKey({
          visible,
          inInertSubtree: !root || Boolean(root.closest("[inert]")),
          hasModalDialog: Boolean(
            doc.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'),
          ),
          isIme,
          view: plusView,
          key: event.key,
          targetInsidePlus,
          targetIsDocumentBody,
          targetIsExternalEditable,
          hasOtherVisibleOverlay,
        })
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPlusOpen(false);
        restoreEditorFocusAndCaret();
        return;
      }
      const actions = plusRootActionsRef.current;
      if (actions.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setPlusActiveIndex((i) => (i + 1) % actions.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setPlusActiveIndex((i) => (i - 1 + actions.length) % actions.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const idx = Math.min(plusActiveIndex, actions.length - 1);
        actions[idx]?.onSelect();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [plusOpen, plusView, plusActiveIndex, visible, isPlusSearchImeEvent, restoreEditorFocusAndCaret]);

  useEffect(() => {
    return () => {
      if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      composerDragCleanupRef.current?.();
      composerDragCleanupRef.current = null;
      composerDragActiveRef.current = false;
    };
  }, []);

  useEffect(() => {
    composerDragCleanupRef.current?.();
    composerDragCleanupRef.current = null;
    composerDragActiveRef.current = false;
    setComposerDrag(null);
    setPlusOpen(false);
  }, [tab.id]);

  const triggerKind = trigger?.kind ?? null;
  const triggerQuery = trigger?.kind === "at" ? trigger.query : "";
  const contextDeckOpen = triggerKind === "at" || (plusOpen && plusView === "context");
  const activeContextQuery = triggerKind === "at" ? triggerQuery : contextQuery;

  // Fetch project files for @ autocomplete & + context deck
  useEffect(() => {
    if (!allowFiles || !contextDeckOpen || !tab.cwd) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      bridge
        .listProjectFiles(tab.cwd, activeContextQuery)
        .then((files) => {
          if (!cancelled) setProjectFiles(files.slice(0, 24));
        })
        .catch(() => {
          if (!cancelled) setProjectFiles([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contextDeckOpen, activeContextQuery, tab.cwd, allowFiles]);

  // Fetch uncommitted Git changed files (single-repo & multi-repo) when context deck opens
  useEffect(() => {
    if (!allowFiles || !contextDeckOpen || !tab.cwd) return;
    let cancelled = false;
    bridge
      .gitWorkspaceSnapshot(tab.cwd)
      .then((snapshot) => {
        if (!cancelled) setGitChangedFiles(extractGitChangedFiles(snapshot));
      })
      .catch(() => {
        if (!cancelled) setGitChangedFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [contextDeckOpen, tab.cwd, allowFiles]);

  // Clear cached git changed files on workspace switch
  useEffect(() => {
    setGitChangedFiles([]);
  }, [tab.cwd]);

  // Ensure skills are loaded when opening @ or + context deck
  useEffect(() => {
    if (!contextDeckOpen || extensions) return;
    void refreshExtensions(tab.cwd || null);
  }, [contextDeckOpen, extensions, refreshExtensions, tab.cwd]);

  const atSuggestions = useMemo<MentionDeckItem[]>(() => {
    if (!trigger || trigger.kind !== "at") return [];
    return buildMentionDeckItems({
      query: trigger.query,
      cwd: tab.cwd,
      attachments: tab.attachments,
      gitChangedFiles,
      projectFiles,
      skills: extensions?.skills ?? [],
      allowFiles,
      allowSkills: (extensions?.skills?.length ?? 0) > 0,
      allowPickLocalFile: allowUploads,
    });
  }, [trigger, tab.cwd, tab.attachments, gitChangedFiles, projectFiles, extensions?.skills, allowFiles, allowUploads, lang]);

  const plusContextItems = useMemo<MentionDeckItem[]>(() => {
    if (!plusOpen || plusView !== "context") return [];
    return buildMentionDeckItems({
      query: contextQuery,
      cwd: tab.cwd,
      attachments: tab.attachments,
      gitChangedFiles,
      projectFiles,
      skills: extensions?.skills ?? [],
      allowFiles,
      allowSkills: (extensions?.skills?.length ?? 0) > 0,
      allowPickLocalFile: allowUploads,
    });
  }, [plusOpen, plusView, contextQuery, tab.cwd, tab.attachments, gitChangedFiles, projectFiles, extensions?.skills, allowFiles, allowUploads, lang]);

  const slashSuggestions = useMemo(() => {
    if (trigger?.kind !== "slash") return [];
    return slashSuggestionsFor(tab.harness, commands, extensions?.skills ?? [], trigger.query, !!tab.chat.sessionId);
  }, [trigger, extensions, commands, tab.harness, tab.chat.sessionId, lang]);

  const activeSuggestionCount =
    trigger?.kind === "at"
      ? atSuggestions.length
      : trigger?.kind === "slash"
        ? slashSuggestions.length
        : 0;

  useEffect(() => {
    setSelectedIndex(0);
  }, [trigger?.kind, trigger?.query]);

  useEffect(() => {
    if (activeSuggestionCount === 0) {
      setSelectedIndex(0);
      return;
    }
    setSelectedIndex((prev) => (prev >= activeSuggestionCount ? activeSuggestionCount - 1 : prev));
  }, [activeSuggestionCount]);

  useEffect(() => {
    setPlusContextIndex(0);
  }, [contextQuery, plusView]);

  useEffect(() => {
    if (plusContextItems.length === 0) {
      setPlusContextIndex(0);
      return;
    }
    setPlusContextIndex((prev) => (prev >= plusContextItems.length ? plusContextItems.length - 1 : prev));
  }, [plusContextItems.length]);

  useEffect(() => {
    setPlusSkillIndex(0);
  }, [skillQuery, plusView]);

  const saveCaretPosition = useCallback(() => {
    const editor = editorRef.current;
    const sel = window.getSelection();
    if (!editor || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editor.contains(range.startContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  const syncDomToStore = useCallback(
    (sourceOverride?: ComposerEditSource): boolean => {
      clearPendingStoreSync();
      const editor = editorRef.current;
      if (!editor || isComposingRef.current) return false;
      const state = useApp.getState();
      const liveTab =
        state.tabs[tab.id] ?? (state.welcomeTab.id === tab.id ? state.welcomeTab : null);
      const liveAttachments = liveTab?.attachments ?? [];
      rememberHydratedAttachments(liveAttachments);
      const validAttachmentIds = new Set(liveAttachments.map((att) => att.id));

      const rawParsed = parseDomToSegments(editor, lastSegmentsRef.current);
      const orphanCheck = stripOrphanMentions(
        rawParsed,
        validAttachmentIds,
        lastSegmentsRef.current,
      );
      const parsed = normalizeAfterEditorInput(lastSegmentsRef.current, orphanCheck.segments);
      const isEffectivelyEmpty = parsed.length === 0;
      const source = sourceOverride ?? pendingInputSourceRef.current;
      pendingInputSourceRef.current = "input";

      if (orphanCheck.stripped) {
        historyBrowsePassRef.current = false;
        getTabUndoHistory().record(
          {
            segments: parsed,
            attachments: liveAttachments,
            caret: readComposerCaretPosition(editor, parsed),
          },
          {
            source,
            forceBreak: source === "paste" || source === "cut" || source === "structural",
          },
        );
        skipNextExternalUndoRecordRef.current = true;
        focusAfterMountRef.current = document.activeElement === editor;
        lastSegmentsRef.current = parsed;
        lastAttachmentsRef.current = liveAttachments;
        lastSyncedTabIdRef.current = "";
        setShowPlaceholder(isEffectivelyEmpty);
        setDraftSegments(parsed);
        setEditorEpoch((n) => n + 1);
        return true;
      }

      if (isEffectivelyEmpty && rawParsed.length > 0) {
        suppressInputSyncRef.current = true;
        try {
          clearEditorContentsNative(editor);
        } finally {
          suppressInputSyncRef.current = false;
        }
        if (document.activeElement === editor) {
          const sel = window.getSelection();
          if (
            !sel ||
            sel.rangeCount === 0 ||
            !sel.anchorNode ||
            !editor.contains(sel.anchorNode)
          ) {
            placeCaretAtEnd(editor);
          }
        }
      }

      const attachmentsChanged =
        liveAttachments.length !== lastAttachmentsRef.current.length ||
        liveAttachments.some((att, i) => att.id !== lastAttachmentsRef.current[i]?.id);
      const changed =
        lastSyncedTabIdRef.current !== tab.id ||
        !segmentsStructurallyEqual(parsed, lastSegmentsRef.current) ||
        attachmentsChanged;
      setShowPlaceholder(isEffectivelyEmpty);
      if (!changed) {
        return false;
      }
      historyBrowsePassRef.current = false;
      getTabUndoHistory().record(
        {
          segments: parsed,
          attachments: liveAttachments,
          caret: readComposerCaretPosition(editor, parsed),
        },
        {
          source,
          forceBreak: source === "paste" || source === "cut" || source === "structural",
        },
      );
      lastSegmentsRef.current = parsed;
      lastAttachmentsRef.current = liveAttachments;
      lastSyncedTabIdRef.current = tab.id;
      setDraftSegments(parsed);
      return true;
    },
    [
      tab.id,
      isComposingRef,
      clearPendingStoreSync,
      getTabUndoHistory,
      setDraftSegments,
      placeCaretAtEnd,
    ],
  );

  const flushPendingStoreSync = useCallback(() => {
    if (pendingSyncDirtyRef.current || pendingSyncTimerRef.current !== null) {
      syncDomToStore();
    }
  }, [syncDomToStore]);

  const scheduleOrSyncInput = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    historyBrowsePassRef.current = false;
    const textLen = (editor.textContent ?? "").length;
    const hadContent = hasDraftSegmentsContent(lastSegmentsRef.current);
    const hasNow = textLen > 0 || Boolean(editor.querySelector(".mention-chip, .quote-chip, .paste-chip"));
    if (
      hadContent &&
      hasNow &&
      textLen >= LARGE_DRAFT_SYNC_THRESHOLD &&
      !hasBtwPrefixInSegments(lastSegmentsRef.current)
    ) {
      getTabUndoHistory().disarmArrowDownRedo();
      setShowPlaceholder(false);
      pendingSyncDirtyRef.current = true;
      if (!unregisterPendingFlushRef.current) {
        unregisterPendingFlushRef.current = registerPendingFlush(() => {
          flushPendingDomRef.current();
        });
      }
      if (pendingSyncTimerRef.current !== null) {
        clearTimeout(pendingSyncTimerRef.current);
      }
      pendingSyncTimerRef.current = setTimeout(() => {
        pendingSyncTimerRef.current = null;
        if (pendingSyncDirtyRef.current) {
          syncDomToStore();
        }
      }, LARGE_DRAFT_SYNC_DEBOUNCE_MS);
      return;
    }
    syncDomToStore();
  }, [getTabUndoHistory, isComposingRef, syncDomToStore]);

  const performComposerUndo = useCallback(
    (mode: "undo" | "redo" | "arrowDownRedo"): boolean => {
      flushPendingStoreSync();
      const history = getTabUndoHistory();
      const editor = editorRef.current;
      if (editor && !history.canUndo() && !history.canRedo()) {
        const liveSegments = parseDomToSegments(editor, lastSegmentsRef.current);
        history.syncCaret({
          segments: liveSegments,
          attachments: tab.attachments,
          caret: readComposerCaretPosition(editor, liveSegments),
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
      skipNextExternalUndoRecordRef.current = true;
      pendingCaretPositionRef.current = target.caret;
      focusAfterMountRef.current = true;
      setHoveredChip(null);
      setTrigger(null);
      dismissedTriggerRef.current = null;
      lastSegmentsRef.current = target.segments;
      lastAttachmentsRef.current = target.attachments;
      lastSyncedTabIdRef.current = "";
      applyComposerUndoSnapshot(tab.id, target.segments, target.attachments);
      setEditorEpoch((n) => n + 1);
      return true;
    },
    [
      applyComposerUndoSnapshot,
      flushPendingStoreSync,
      getTabUndoHistory,
      tab.attachments,
      tab.id,
    ],
  );

  // Route all native undo/redo input events through SmartUndoHistory so browser
  // historyUndo/historyRedo never leaks across tab boundaries or fights smart checkpoints.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const handleBeforeInput = (event: InputEvent) => {
      if (!isHistoryInputType(event.inputType)) return;
      event.preventDefault();
      const dir = event.inputType === "historyUndo" ? "undo" : "redo";
      performComposerUndo(dir);
    };
    editor.addEventListener("beforeinput", handleBeforeInput);
    return () => {
      editor.removeEventListener("beforeinput", handleBeforeInput);
    };
  }, [tab.id, editorEpoch, performComposerUndo]);

  // Flush any pending debounced large-draft sync on unmount.
  useEffect(() => {
    return () => {
      flushPendingDomRef.current();
      clearPendingStoreSync();
    };
  }, [clearPendingStoreSync]);

  const refreshTrigger = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    saveCaretPosition();
    const next = detectEditorTrigger(editor);
    const dismissed = dismissedTriggerRef.current;
    if (dismissed) {
      if (
        next &&
        next.kind === dismissed.kind &&
        next.textNode === dismissed.textNode &&
        next.startOffset === dismissed.startOffset
      ) {
        setTrigger((prev) => (prev === null ? prev : null));
        return;
      }
      dismissedTriggerRef.current = null;
    }
    setTrigger((prev) => {
      if (
        prev &&
        next &&
        prev.kind === next.kind &&
        prev.query === next.query &&
        prev.textNode === next.textNode &&
        prev.startOffset === next.startOffset &&
        prev.endOffset === next.endOffset
      ) {
        return prev;
      }
      return next;
    });
  }, [isComposingRef, saveCaretPosition]);

  const placeCaretAfterNode = useCallback((node: Node) => {
    const editor = editorRef.current;
    if (!editor) return;
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    savedRangeRef.current = range.cloneRange();
  }, []);

  const getInsertionRange = useCallback((editor: HTMLElement): Range => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const current = sel.getRangeAt(0);
      if (editor.contains(current.startContainer)) {
        return current.cloneRange();
      }
    }
    const saved = savedRangeRef.current;
    if (saved && editor.contains(saved.startContainer)) {
      return saved.cloneRange();
    }
    const endRange = document.createRange();
    endRange.selectNodeContents(editor);
    endRange.collapse(false);
    return endRange;
  }, []);

  const insertMentionAtCaret = useCallback(
    (attachment: AttachmentItem) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (!editor) return;
      const range = getInsertionRange(editor);
      const chip = createMentionChipElement({
        type: "mention",
        attachmentId: attachment.id,
        label: attachmentDisplayLabel(attachment),
        path: attachment.path,
        kind: attachment.kind,
      });
      suppressInputSyncRef.current = true;
      let result: ReturnType<typeof insertMentionAtRange>;
      try {
        result = insertMentionAtRange(editor, range, chip);
      } finally {
        suppressInputSyncRef.current = false;
      }
      if (!result.usedNative && result.fallbackSpace) {
        placeCaretAfterNode(result.fallbackSpace);
      } else {
        saveCaretPosition();
      }
      syncDomToStore("structural");
      setTrigger(null);
    },
    [flushPendingStoreSync, getInsertionRange, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const insertPasteChipAtCaret = useCallback(
    (plainText: string) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (!editor || !plainText) return;
      const range = getInsertionRange(editor);
      const chip = createPasteChipElement({
        type: "paste",
        id: makeLocalId("paste"),
        text: plainText,
      });
      suppressInputSyncRef.current = true;
      let result: ReturnType<typeof insertPasteChipAtRange>;
      try {
        result = insertPasteChipAtRange(editor, range, chip);
      } finally {
        suppressInputSyncRef.current = false;
      }
      if (!result.usedNative) {
        if (result.fallbackSpace) {
          placeCaretAfterNode(result.fallbackSpace);
        }
      } else {
        saveCaretPosition();
      }
      syncDomToStore("paste");
      setTrigger(null);
    },
    [
      flushPendingStoreSync,
      getInsertionRange,
      placeCaretAfterNode,
      saveCaretPosition,
      syncDomToStore,
    ],
  );

  const insertTextAtCaret = useCallback(
    (text: string, source: ComposerEditSource = "structural") => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (!editor || !text) return;
      const range = getInsertionRange(editor);
      suppressInputSyncRef.current = true;
      let result: ReturnType<typeof insertPlainTextAtRange>;
      try {
        result = insertPlainTextAtRange(editor, range, text);
      } finally {
        suppressInputSyncRef.current = false;
      }
      if (!result.usedNative) {
        if (result.fallbackNode) {
          placeCaretAfterNode(result.fallbackNode);
        }
      } else {
        saveCaretPosition();
      }
      syncDomToStore(source);
      setTrigger(null);
    },
    [
      flushPendingStoreSync,
      getInsertionRange,
      placeCaretAfterNode,
      saveCaretPosition,
      syncDomToStore,
    ],
  );

  const replaceTriggerWithMention = useCallback(
    (active: ActiveTrigger, attachment: AttachmentItem) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (!editor || !editor.contains(active.textNode)) {
        insertMentionAtCaret(attachment);
        return;
      }
      isComposingRef.current = false;
      const range = document.createRange();
      const maxLen = active.textNode.length;
      range.setStart(active.textNode, Math.min(active.startOffset, maxLen));
      range.setEnd(active.textNode, Math.min(active.endOffset, maxLen));

      const chip = createMentionChipElement({
        type: "mention",
        attachmentId: attachment.id,
        label: attachmentDisplayLabel(attachment),
        path: attachment.path,
        kind: attachment.kind,
      });
      suppressInputSyncRef.current = true;
      let result: ReturnType<typeof insertMentionAtRange>;
      try {
        result = insertMentionAtRange(editor, range, chip);
      } finally {
        suppressInputSyncRef.current = false;
      }
      if (!result.usedNative && result.fallbackSpace) {
        placeCaretAfterNode(result.fallbackSpace);
      } else {
        saveCaretPosition();
      }
      syncDomToStore("structural");
      setTrigger(null);
    },
    [flushPendingStoreSync, insertMentionAtCaret, isComposingRef, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const replaceTriggerWithCommand = useCallback(
    (active: ActiveTrigger, commandName: string) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      const inserted = `/${commandName.replace(/^\//, "")} `;
      if (!editor || !editor.contains(active.textNode)) {
        insertTextAtCaret(inserted);
        return;
      }
      isComposingRef.current = false;
      const range = document.createRange();
      const maxLen = active.textNode.length;
      range.setStart(active.textNode, Math.min(active.startOffset, maxLen));
      range.setEnd(active.textNode, Math.min(active.endOffset, maxLen));
      suppressInputSyncRef.current = true;
      let result: ReturnType<typeof insertPlainTextAtRange>;
      try {
        result = insertPlainTextAtRange(editor, range, inserted);
      } finally {
        suppressInputSyncRef.current = false;
      }
      if (!result.usedNative && result.fallbackNode) {
        placeCaretAfterNode(result.fallbackNode);
      } else {
        saveCaretPosition();
      }
      syncDomToStore("structural");
      setTrigger(null);
    },
    [flushPendingStoreSync, insertTextAtCaret, isComposingRef, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const clearActiveTrigger = useCallback(
    (active: ActiveTrigger) => {
      const editor = editorRef.current;
      if (editor && editor.contains(active.textNode)) {
        isComposingRef.current = false;
        const range = document.createRange();
        const maxLen = active.textNode.length;
        range.setStart(active.textNode, Math.min(active.startOffset, maxLen));
        range.setEnd(active.textNode, Math.min(active.endOffset, maxLen));
        clearRangeNative(editor, range);
        saveCaretPosition();
        syncDomToStore("structural");
      }
      dismissedTriggerRef.current = null;
      setTrigger(null);
    },
    [isComposingRef, saveCaretPosition, syncDomToStore],
  );

  const attachWorkspaceRelPath = useCallback(
    (relPath: string): AttachmentItem => {
      const fullPath = joinWorkspacePath(tab.cwd, relPath);
      const currentAttachments = () => {
        const state = useApp.getState();
        return (
          state.tabs[tab.id]?.attachments ??
          (state.welcomeTab.id === tab.id ? state.welcomeTab.attachments : [])
        );
      };
      const existing = currentAttachments().find((att) => att.path === fullPath);
      if (existing) {
        if (
          ((existing.kind === "image" && !existing.data) ||
            (existing.kind === "video" && !existing.previewUrl)) &&
          existing.path
        ) {
          void hydrateAttachment(tab.id, existing.id, existing.path);
        }
        return existing;
      }
      const name = relPath.split("/").filter(Boolean).pop() ?? relPath;
      const draftAttachment: AttachmentItem = {
        id: makeLocalId("file"),
        kind: inferAttachmentKind(name),
        index: 1,
        name,
        path: fullPath,
      };
      addAttachments([draftAttachment]);
      const added =
        currentAttachments().find((att) => att.id === draftAttachment.id) ??
        draftAttachment;
      void hydrateAttachment(tab.id, added.id, fullPath);
      return added;
    },
    [tab.cwd, tab.id, addAttachments, hydrateAttachment],
  );

  const attachBrowserFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const noImages = rejectsImages(tab);
      const supportedFiles: File[] = [];
      let rejectedImagesCount = 0;
      let rejectedFilesCount = 0;

      for (const file of files) {
        const kind = inferAttachmentKind(file.name, file.type);
        if (kind === "image" && isImageFile(file)) {
          if (noImages) {
            rejectedImagesCount += 1;
            continue;
          }
          supportedFiles.push(file);
        } else {
          if (!allowFiles) {
            rejectedFilesCount += 1;
            continue;
          }
          supportedFiles.push(file);
        }
      }

      if (rejectedImagesCount > 0) {
        showToast(msg("此运行环境不支持图片"), "warn");
      }
      if (rejectedFilesCount > 0) {
        showToast(msg("此运行环境不支持文件引用"), "warn");
      }
      if (supportedFiles.length === 0) return;

      const withPaths: string[] = [];
      const browserOnly: File[] = [];
      for (const file of supportedFiles) {
        const nativePath = (file as File & { path?: string }).path;
        if (nativePath) withPaths.push(nativePath);
        else browserOnly.push(file);
      }

      if (withPaths.length > 0) {
        try {
          await addFilePaths(withPaths);
        } catch (error: unknown) {
          const message =
            error && typeof error === "object" && "message" in error
              ? String((error as { message: unknown }).message)
              : String(error);
          showToast(msg("无法添加附件：{message}", { message }), "error");
        }
      }

      if (browserOnly.length > 0) {
        const built: AttachmentItem[] = [];
        const failedImages: string[] = [];
        for (const file of browserOnly) {
          const kind = inferAttachmentKind(file.name, file.type);
          if (kind === "image" && isImageFile(file)) {
            try {
              const imgAtt = await readImageAttachment(file);
              if (!imgAtt.data) {
                failedImages.push(file.name || msg("图片"));
                continue;
              }
              built.push(imgAtt);
              continue;
            } catch {
              failedImages.push(file.name || msg("图片"));
              continue;
            }
          }
          const previewUrl =
            kind === "video" && typeof URL.createObjectURL === "function"
              ? URL.createObjectURL(file)
              : undefined;
          built.push({
            id: makeLocalId("file"),
            kind,
            index: 1,
            name: file.name || msg("附件"),
            size: file.size,
            mediaType: file.type || undefined,
            ...(previewUrl ? { previewUrl } : {}),
          });
        }
        if (built.length > 0) addAttachments(built);
        if (failedImages.length > 0) {
          showToast(msg("无法读取图片：{name}", { name: failedImages[0] }), "error");
        }
      }
    },
    [tab, allowFiles, addAttachments, addFilePaths, showToast],
  );

  const handlePickFiles = useCallback(async () => {
    setPlusOpen(false);
    const inTauri = "__TAURI_INTERNALS__" in window;
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await addFilePaths(paths);
        restoreEditorFocusAndCaret();
        return;
      }
      if (inTauri) {
        restoreEditorFocusAndCaret();
        return;
      }
    } catch (error: unknown) {
      if (inTauri) {
        const message =
          error && typeof error === "object" && "message" in error
            ? String((error as { message: unknown }).message)
            : String(error);
        showToast(msg("无法添加附件：{message}", { message }), "error");
        restoreEditorFocusAndCaret();
        return;
      }
      // fall through in browser preview
    }
    if (!inTauri) {
      fileInputRef.current?.click();
    }
  }, [addFilePaths, restoreEditorFocusAndCaret, showToast]);

  const chooseAtSuggestion = useCallback(
    (item: MentionDeckItem) => {
      if (!trigger || trigger.kind !== "at") return;
      if (item.kind === "attachment") {
        replaceTriggerWithMention(trigger, item.attachment);
        return;
      }
      if (item.kind === "skill") {
        replaceTriggerWithCommand(trigger, item.skill.slug);
        return;
      }
      if (item.kind === "pickLocalFile") {
        clearActiveTrigger(trigger);
        void handlePickFiles();
        return;
      }
      const relPath =
        item.kind === "gitChanged" ? item.file.workspaceRelPath : item.relPath;
      const attached = attachWorkspaceRelPath(relPath);
      replaceTriggerWithMention(trigger, attached);
    },
    [
      trigger,
      attachWorkspaceRelPath,
      clearActiveTrigger,
      handlePickFiles,
      replaceTriggerWithCommand,
      replaceTriggerWithMention,
    ],
  );

  const chooseSlashSuggestion = useCallback(
    (item: SlashSuggestion) => {
      if (!trigger || trigger.kind !== "slash") return;
      replaceTriggerWithCommand(trigger, item.name);
    },
    [trigger, replaceTriggerWithCommand],
  );

  const insertSlashCommandFromMenu = useCallback(
    (rawName: string) => {
      const clean = `/${rawName.replace(/^\//, "")} `;
      insertTextAtCaret(clean);
      setPlusOpen(false);
    },
    [insertTextAtCaret],
  );

  const chooseContextFromPlus = useCallback(
    (item: MentionDeckItem) => {
      if (item.kind === "pickLocalFile") {
        void handlePickFiles();
        return;
      }
      if (item.kind === "skill") {
        insertSlashCommandFromMenu(item.skill.slug);
        return;
      }
      if (item.kind === "attachment") {
        setPlusOpen(false);
        insertMentionAtCaret(item.attachment);
        editorRef.current?.focus();
        return;
      }
      const relPath =
        item.kind === "gitChanged" ? item.file.workspaceRelPath : item.relPath;
      attachWorkspaceRelPath(relPath);
      setPlusOpen(false);
      restoreEditorFocusAndCaret();
    },
    [attachWorkspaceRelPath, handlePickFiles, insertMentionAtCaret, insertSlashCommandFromMenu, restoreEditorFocusAndCaret],
  );

  const effectiveSegments = tab.segments.length > 0 ? tab.segments : textToSegments(tab.draft);
  const isBtwDraft = hasBtwPrefixInSegments(effectiveSegments);
  const hasDraftText = hasDraftSegmentsContent(effectiveSegments);
  const imagesUnsupported = rejectsImages(tab) && tab.images.length > 0;
  const hasAnyContent =
    hasDraftText || tab.attachments.length > 0 || tab.images.length > 0;
  const submitMode = imagesUnsupported ? "images_unsupported" : resolveComposerSubmitMode({
    running,
    blocked,
    canLaunch,
    hasDraft: hasDraftText,
    hasAttachments: tab.attachments.length > 0,
    hasImages: tab.images.length > 0,
    isBtw: isBtwDraft,
  });

  const softDisabled =
    submitMode === "images_unsupported" ||
    (submitMode === "disabled" && hasAnyContent && (!canLaunch || blocked));

  const handleSubmit = useCallback(() => {
    flushPendingStoreSync();
    const state = useApp.getState();
    const liveTab =
      state.tabs[tab.id] ?? (state.welcomeTab.id === tab.id ? state.welcomeTab : tab);
    const liveSegments =
      liveTab.segments.length > 0 ? liveTab.segments : textToSegments(liveTab.draft);
    const liveHasDraft = hasDraftSegmentsContent(liveSegments);
    const liveIsBtw = hasBtwPrefixInSegments(liveSegments);
    const liveImagesUnsupported = rejectsImages(liveTab) && liveTab.images.length > 0;
    const hasAnyContent =
      liveHasDraft || liveTab.attachments.length > 0 || liveTab.images.length > 0;
    const liveSubmitMode = liveImagesUnsupported
      ? "images_unsupported"
      : resolveComposerSubmitMode({
          running,
          blocked,
          canLaunch,
          hasDraft: liveHasDraft,
          hasAttachments: liveTab.attachments.length > 0,
          hasImages: liveTab.images.length > 0,
          isBtw: liveIsBtw,
        });
    if (liveSubmitMode === "images_unsupported") {
      showToast(msg("此运行环境不支持图片"), "warn");
      return;
    }
    if (liveSubmitMode === "disabled") {
      if (!canLaunch && hasAnyContent) {
        if (lockReason) showToast(lockReason, "warn");
      } else if (blocked && hasAnyContent) {
        showToast(msg("请先处理当前的确认请求"), "info");
      }
      return;
    }
    void send();
  }, [flushPendingStoreSync, tab, running, blocked, canLaunch, lockReason, send, showToast]);

  const handleAcceptSuggestion = useCallback(() => {
    const suggestion = tab.chat.promptSuggestion?.trim();
    if (!suggestion || running || blocked) return;
    if (!canLaunch) {
      focusAfterMountRef.current = true;
    }
    setDraftSegments([{ type: "text", text: suggestion }]);
    if (canLaunch) {
      void send();
    }
  }, [tab.chat.promptSuggestion, running, blocked, canLaunch, setDraftSegments, send]);

  const removeQuoteFromDraft = useCallback(
    (quoteId: string) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (editor) {
        suppressInputSyncRef.current = true;
        let deleted = false;
        try {
          deleted = deleteQuoteChipNative(editor, quoteId);
        } finally {
          suppressInputSyncRef.current = false;
        }
        if (deleted) {
          setHoveredChip(null);
          saveCaretPosition();
          syncDomToStore("structural");
          return;
        }
      }
      const current = editor ? parseDomToSegments(editor) : lastSegmentsRef.current;
      const next = removeQuoteSegment(current, quoteId);
      if (next === current) return;
      historyBrowsePassRef.current = false;
      getTabUndoHistory().record(
        { segments: next, attachments: tab.attachments, caret: { kind: "end" } },
        { source: "structural", forceBreak: true },
      );
      skipNextExternalUndoRecordRef.current = true;
      focusAfterMountRef.current = true;
      setHoveredChip(null);
      lastSegmentsRef.current = next;
      lastAttachmentsRef.current = tab.attachments;
      lastSyncedTabIdRef.current = "";
      setDraftSegments(next);
      setEditorEpoch((n) => n + 1);
    },
    [flushPendingStoreSync, getTabUndoHistory, saveCaretPosition, setDraftSegments, syncDomToStore, tab.attachments],
  );

  const removePasteFromDraft = useCallback(
    (pasteId: string) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      if (editor) {
        suppressInputSyncRef.current = true;
        let deleted = false;
        try {
          deleted = deletePasteChipNative(editor, pasteId);
        } finally {
          suppressInputSyncRef.current = false;
        }
        if (deleted) {
          setHoveredChip(null);
          saveCaretPosition();
          syncDomToStore("structural");
          return;
        }
      }
      const current = editor ? parseDomToSegments(editor) : lastSegmentsRef.current;
      const next = removePasteSegment(current, pasteId);
      if (next === current) return;
      historyBrowsePassRef.current = false;
      getTabUndoHistory().record(
        { segments: next, attachments: tab.attachments, caret: { kind: "end" } },
        { source: "structural", forceBreak: true },
      );
      skipNextExternalUndoRecordRef.current = true;
      focusAfterMountRef.current = true;
      setHoveredChip(null);
      lastSegmentsRef.current = next;
      lastAttachmentsRef.current = tab.attachments;
      lastSyncedTabIdRef.current = "";
      setDraftSegments(next);
      setEditorEpoch((n) => n + 1);
    },
    [flushPendingStoreSync, getTabUndoHistory, saveCaretPosition, setDraftSegments, syncDomToStore, tab.attachments],
  );

  const expandPasteInDraft = useCallback(
    (pasteId: string) => {
      flushPendingStoreSync();
      const editor = editorRef.current;
      const current = editor ? parseDomToSegments(editor) : lastSegmentsRef.current;
      const expanded = expandPasteSegment(current, pasteId);
      if (!expanded) return;
      const caret: ComposerCaretPosition = {
        kind: "text",
        segmentIndex: expanded.expandedSegmentIndex,
        charOffset: expanded.expandedStartOffset,
      };
      historyBrowsePassRef.current = false;
      getTabUndoHistory().record(
        { segments: expanded.segments, attachments: tab.attachments, caret },
        { source: "structural", forceBreak: true },
      );
      skipNextExternalUndoRecordRef.current = true;
      pendingCaretPositionRef.current = caret;
      focusAfterMountRef.current = true;
      setHoveredChip(null);
      setTrigger(null);
      lastSegmentsRef.current = expanded.segments;
      lastAttachmentsRef.current = tab.attachments;
      lastSyncedTabIdRef.current = "";
      setDraftSegments(expanded.segments);
      setEditorEpoch((n) => n + 1);
    },
    [flushPendingStoreSync, getTabUndoHistory, setDraftSegments, tab.attachments],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (ime.isImeEvent(event)) return;

    if (isUndoShortcut(event)) {
      event.preventDefault();
      performComposerUndo("undo");
      return;
    }
    if (isRedoShortcut(event)) {
      event.preventDefault();
      performComposerUndo("redo");
      return;
    }
    if (isUndoRedoShortcut(event)) {
      event.preventDefault();
      return;
    }

    if (
      (event.key === "Backspace" || event.key === "Delete") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const editor = editorRef.current;
      if (editor) {
        const targetChip = findAdjacentRemovableChipForDeletion(
          editor,
          event.key === "Backspace" ? "backward" : "forward",
        );
        if (targetChip) {
          event.preventDefault();
          if (targetChip.kind === "quote") {
            removeQuoteFromDraft(targetChip.id);
          } else {
            removePasteFromDraft(targetChip.id);
          }
          return;
        }
      }
    }

    if (activeSuggestionCount > 0 && trigger) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((index) => (index + 1) % activeSuggestionCount);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex(
          (index) => (index - 1 + activeSuggestionCount) % activeSuggestionCount,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        if (trigger.kind === "at" && atSuggestions[selectedIndex]) {
          chooseAtSuggestion(atSuggestions[selectedIndex]);
        } else if (trigger.kind === "slash" && slashSuggestions[selectedIndex]) {
          chooseSlashSuggestion(slashSuggestions[selectedIndex]);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        dismissedTriggerRef.current = {
          kind: trigger.kind,
          textNode: trigger.textNode,
          startOffset: trigger.startOffset,
        };
        setTrigger(null);
        return;
      }
    }

    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !running &&
      !blocked &&
      !acpTab &&
      tab.chat.promptSuggestion &&
      !hasDraftText &&
      tab.attachments.length === 0
    ) {
      event.preventDefault();
      insertTextAtCaret(tab.chat.promptSuggestion);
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
      getTabUndoHistory().disarmArrowDownRedo();
    }

    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      flushPendingStoreSync();
      const direction = event.key === "ArrowUp" ? "up" : "down";
      const undoHistory = getTabUndoHistory();

      if (direction === "down" && undoHistory.canRedoOnArrowDown()) {
        if (performComposerUndo("arrowDownRedo")) {
          event.preventDefault();
          return;
        }
      }
      if (direction === "up") {
        undoHistory.disarmArrowDownRedo();
      }

      const editor = editorRef.current;
      const state = useApp.getState();
      const liveTab =
        state.tabs[tab.id] ?? (state.welcomeTab.id === tab.id ? state.welcomeTab : tab);
      const currentSnapshot: ComposerDraftSnapshot = {
        draft: liveTab.draft,
        segments: liveTab.segments,
        attachments: liveTab.attachments,
        images: liveTab.images,
      };
      const liveHistory = liveTab.composerHistory ?? null;
      const canFastPassHistory =
        liveHistory !== null &&
        historyBrowsePassRef.current &&
        (!editor || (window.getSelection()?.isCollapsed ?? true));
      const onEdgeLine =
        canFastPassHistory ||
        !editor ||
        isCaretOnVisualEdgeLine(editor, direction === "up" ? "first" : "last");

      if (onEdgeLine && (direction === "up" || liveHistory !== null)) {
        const next = stepComposerHistory(
          promptHistory,
          liveHistory,
          currentSnapshot,
          direction,
        );
        if (next) {
          event.preventDefault();
          historyBrowsePassRef.current = next.history !== null;
          skipNextExternalUndoRecordRef.current = true;
          mainComposerUndoRegistry.onHistoryStep(
            tab.id,
            {
              segments: next.draft.segments,
              attachments: next.draft.attachments,
              caret: { kind: "end" },
            },
            next.history !== null,
            liveHistory !== null,
          );
          focusAfterMountRef.current = true;
          lastSegmentsRef.current = next.draft.segments;
          lastAttachmentsRef.current = next.draft.attachments;
          lastSyncedTabIdRef.current = "";
          applyComposerHistory(tab.id, next.draft, next.history);
          setEditorEpoch((n) => n + 1);
          setTrigger(null);
          return;
        }
      }
      historyBrowsePassRef.current = false;
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const writeSelectedSegmentsToClipboard = (
    event: ClipboardEvent<HTMLDivElement>,
    cut: boolean,
  ) => {
    const editor = editorRef.current;
    const sel = window.getSelection();
    if (!editor || !sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return;

    const { segments: selectedSegments, hasStructured, expandedRange } =
      extractSelectedSegments(editor, range);
    if (!hasStructured) return;

    event.preventDefault();
    event.clipboardData.setData("text/plain", segmentsToPlainText(selectedSegments));
    event.clipboardData.setData(COMPOSER_DRAFT_CLIPBOARD_MIME, JSON.stringify(selectedSegments));
    if (cut) {
      suppressInputSyncRef.current = true;
      try {
        clearRangeNative(editor, expandedRange ?? range);
      } finally {
        suppressInputSyncRef.current = false;
      }
      saveCaretPosition();
      syncDomToStore("cut");
      refreshTrigger();
    }
  };

  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    writeSelectedSegmentsToClipboard(event, false);
  };

  const onCut = (event: ClipboardEvent<HTMLDivElement>) => {
    writeSelectedSegmentsToClipboard(event, true);
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length > 0) {
      event.preventDefault();
      void attachBrowserFiles(imageFiles);
      return;
    }

    event.preventDefault();
    flushPendingStoreSync();
    const rawStructured = event.clipboardData.getData(COMPOSER_DRAFT_CLIPBOARD_MIME);
    const parsedStructured = parseClipboardDraftSegments(rawStructured);
    if (parsedStructured && editorRef.current) {
      const editor = editorRef.current;
      const currentSegments = parseDomToSegments(editor);
      const existingQuoteIds = new Set(
        currentSegments
          .filter((seg): seg is Extract<DraftSegment, { type: "quote" }> => seg.type === "quote")
          .map((seg) => seg.id),
      );
      const existingPasteIds = new Set(
        currentSegments
          .filter((seg): seg is Extract<DraftSegment, { type: "paste" }> => seg.type === "paste")
          .map((seg) => seg.id),
      );
      const reconciled = reconcilePastedSegments(
        parsedStructured,
        tab.attachments,
        existingQuoteIds,
        () => makeLocalId("quote"),
        existingPasteIds,
        () => makeLocalId("paste"),
      );
      if (reconciled.length > 0) {
        const range = getInsertionRange(editor);
        suppressInputSyncRef.current = true;
        let result: ReturnType<typeof insertSegmentsAtRange>;
        try {
          result = insertSegmentsAtRange(editor, range, reconciled, (seg) =>
            seg.type === "quote"
              ? createQuoteChipElement(seg)
              : seg.type === "paste"
                ? createPasteChipElement(seg)
                : createMentionChipElement(seg),
          );
        } finally {
          suppressInputSyncRef.current = false;
        }
        if (!result.usedNative) {
          if (result.lastInsertedNode) {
            placeCaretAfterNode(result.lastInsertedNode);
          }
        } else {
          saveCaretPosition();
        }
        syncDomToStore("paste");
        setTrigger(null);
        return;
      }
    }

    const plain = normalizePastedText(event.clipboardData.getData("text/plain"));
    if (plain) {
      if (shouldCollapsePastedText(plain)) {
        insertPasteChipAtCaret(plain);
      } else {
        insertTextAtCaret(plain, "paste");
      }
    }
  };

  const isDragging = visible && draggingOver;

  const attachmentThumbSrc = (att: AttachmentItem | undefined): string | undefined =>
    att?.kind === "image" && att.data && att.mediaType
      ? `data:${att.mediaType};base64,${att.data}`
      : undefined;

  const startTrayAttachmentDrag = (
    event: React.MouseEvent<HTMLElement>,
    att: AttachmentItem,
  ) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    const editor = editorRef.current;
    const editorWrap = editorWrapRef.current;
    if (!editor || !editorWrap) return;

    composerDragCleanupRef.current?.();
    let latestDrop: ResolvedDropTarget | null = null;
    const label = attachmentDisplayLabel(att);
    const thumbSrc = attachmentThumbSrc(att);

    composerDragCleanupRef.current = startComposerPointerDrag(event, {
      scrollContainer: editor,
      onDragStart: (pt) => {
        composerDragActiveRef.current = true;
        setHoveredChip(null);
        setTrigger(null);
        latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
        setComposerDrag({
          kind: "tray-attachment",
          label,
          attachmentKind: att.kind,
          thumbSrc,
          pointerX: pt.x,
          pointerY: pt.y,
          indicator: latestDrop?.indicator ?? null,
        });
      },
      onPointerMove: (pt) => {
        latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
        setComposerDrag((prev) =>
          prev
            ? {
                ...prev,
                pointerX: pt.x,
                pointerY: pt.y,
                indicator: latestDrop?.indicator ?? null,
              }
            : null,
        );
      },
      onCommit: (pt) => {
        composerDragCleanupRef.current = null;
        composerDragActiveRef.current = false;
        const drop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y) ?? latestDrop;
        setComposerDrag(null);
        if (!drop) return;
        flushPendingStoreSync();
        const currentSegments = parseDomToSegments(editor);
        const result = insertMentionAtSegmentCursor(currentSegments, drop.cursor, {
          type: "mention",
          attachmentId: att.id,
          label,
          ...(att.path ? { path: att.path } : {}),
          kind: att.kind,
        });
        const caret: ComposerCaretPosition = {
          kind: "afterSegment",
          segmentIndex: result.insertedSegmentIndex,
        };
        pendingCaretPositionRef.current = caret;
        focusAfterMountRef.current = true;
        setDraftSegments(result.segments);
      },
      onCancel: () => {
        composerDragCleanupRef.current = null;
        composerDragActiveRef.current = false;
        setComposerDrag(null);
      },
    });
  };

  const handleEditorMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    historyBrowsePassRef.current = false;
    getTabUndoHistory().disarmArrowDownRedo();
    const target = event.target as HTMLElement | null;
    if (!target || event.button !== 0) return;
    const editor = editorRef.current;
    const editorWrap = editorWrapRef.current;
    if (!editor || !editorWrap) return;

    const mentionChip = target.closest(".mention-chip") as HTMLElement | null;
    if (mentionChip && editor.contains(mentionChip)) {
      event.preventDefault();
      const sourceSegmentIndex = findMentionSegmentIndexForElement(editor, mentionChip);
      if (sourceSegmentIndex < 0) return;
      const attId = mentionChip.dataset.attachmentId || mentionChip.dataset.mentionId || "";
      const matchedAtt = tab.attachments.find((item) => item.id === attId);
      const label = mentionChip.dataset.label || mentionChip.textContent || "";
      const attachmentKind = (mentionChip.dataset.kind as AttachmentKind) || matchedAtt?.kind || "file";
      const thumbSrc = attachmentThumbSrc(matchedAtt);

      composerDragCleanupRef.current?.();
      let latestDrop: ResolvedDropTarget | null = null;

      composerDragCleanupRef.current = startComposerPointerDrag(event, {
        scrollContainer: editor,
        onDragStart: (pt) => {
          composerDragActiveRef.current = true;
          setHoveredChip(null);
          setTrigger(null);
          mentionChip.dataset.dragging = "true";
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag({
            kind: "editor-mention",
            label,
            attachmentKind,
            thumbSrc,
            pointerX: pt.x,
            pointerY: pt.y,
            indicator: latestDrop?.indicator ?? null,
          });
        },
        onPointerMove: (pt) => {
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag((prev) =>
            prev
              ? {
                  ...prev,
                  pointerX: pt.x,
                  pointerY: pt.y,
                  indicator: latestDrop?.indicator ?? null,
                }
              : null,
          );
        },
        onCommit: (pt) => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete mentionChip.dataset.dragging;
          const drop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y) ?? latestDrop;
          setComposerDrag(null);
          if (!drop) return;
          flushPendingStoreSync();
          const currentSegments = parseDomToSegments(editor);
          const moved = moveMentionToSegmentCursor(currentSegments, sourceSegmentIndex, drop.cursor);
          if (!moved) {
            editor.focus();
            placeCaretAfterNode(mentionChip);
            return;
          }
          pendingCaretPositionRef.current = {
            kind: "afterSegment",
            segmentIndex: moved.insertedSegmentIndex,
          };
          focusAfterMountRef.current = true;
          setDraftSegments(moved.segments);
        },
        onCancel: () => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete mentionChip.dataset.dragging;
          setComposerDrag(null);
        },
        onClickWithoutDrag: () => {
          editor.focus();
          placeCaretAfterNode(mentionChip);
        },
      });
      return;
    }

    const quoteChip = target.closest(".quote-chip") as HTMLElement | null;
    if (quoteChip && editor.contains(quoteChip)) {
      event.preventDefault();
      const quoteId = quoteChip.dataset.quoteId || "";
      const quoteText = quoteChip.dataset.quoteText || "";
      if (!quoteId) return;

      composerDragCleanupRef.current?.();
      let latestDrop: ResolvedDropTarget | null = null;

      composerDragCleanupRef.current = startComposerPointerDrag(event, {
        scrollContainer: editor,
        onDragStart: (pt) => {
          composerDragActiveRef.current = true;
          setHoveredChip(null);
          setTrigger(null);
          quoteChip.dataset.dragging = "true";
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag({
            kind: "editor-quote",
            label: quoteText,
            pointerX: pt.x,
            pointerY: pt.y,
            indicator: latestDrop?.indicator ?? null,
          });
        },
        onPointerMove: (pt) => {
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag((prev) =>
            prev
              ? {
                  ...prev,
                  pointerX: pt.x,
                  pointerY: pt.y,
                  indicator: latestDrop?.indicator ?? null,
                }
              : null,
          );
        },
        onCommit: (pt) => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete quoteChip.dataset.dragging;
          const drop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y) ?? latestDrop;
          setComposerDrag(null);
          if (!drop) return;
          flushPendingStoreSync();
          const currentSegments = parseDomToSegments(editor);
          const moved = moveQuoteToSegmentCursor(currentSegments, quoteId, drop.cursor);
          if (!moved) {
            editor.focus();
            placeCaretAfterNode(quoteChip);
            return;
          }
          pendingCaretPositionRef.current = {
            kind: "afterSegment",
            segmentIndex: moved.insertedSegmentIndex,
          };
          focusAfterMountRef.current = true;
          setDraftSegments(moved.segments);
        },
        onCancel: () => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete quoteChip.dataset.dragging;
          setComposerDrag(null);
        },
        onClickWithoutDrag: () => {
          editor.focus();
          placeCaretAfterNode(quoteChip);
        },
      });
      return;
    }

    const pasteChip = target.closest(".paste-chip") as HTMLElement | null;
    if (pasteChip && editor.contains(pasteChip)) {
      event.preventDefault();
      const pasteId = pasteChip.dataset.pasteId || "";
      if (!pasteId) return;
      const pasteText =
        resolvePasteText(pasteId) ??
        lastSegmentsRef.current.find(
          (seg): seg is Extract<DraftSegment, { type: "paste" }> =>
            seg.type === "paste" && seg.id === pasteId,
        )?.text ??
        "";
      const pasteLabel = pasteText ? pasteChipLabel(pasteText) : pasteChip.textContent || "";

      composerDragCleanupRef.current?.();
      let latestDrop: ResolvedDropTarget | null = null;

      composerDragCleanupRef.current = startComposerPointerDrag(event, {
        scrollContainer: editor,
        onDragStart: (pt) => {
          composerDragActiveRef.current = true;
          setHoveredChip(null);
          setTrigger(null);
          pasteChip.dataset.dragging = "true";
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag({
            kind: "editor-paste",
            label: pasteLabel,
            pointerX: pt.x,
            pointerY: pt.y,
            indicator: latestDrop?.indicator ?? null,
          });
        },
        onPointerMove: (pt) => {
          latestDrop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y);
          setComposerDrag((prev) =>
            prev
              ? {
                  ...prev,
                  pointerX: pt.x,
                  pointerY: pt.y,
                  indicator: latestDrop?.indicator ?? null,
                }
              : null,
          );
        },
        onCommit: (pt) => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete pasteChip.dataset.dragging;
          const drop = resolveInlineDropTarget(editor, editorWrap, pt.x, pt.y) ?? latestDrop;
          setComposerDrag(null);
          if (!drop) return;
          flushPendingStoreSync();
          const currentSegments = parseDomToSegments(editor);
          const moved = movePasteToSegmentCursor(currentSegments, pasteId, drop.cursor);
          if (!moved) {
            editor.focus();
            placeCaretAfterNode(pasteChip);
            return;
          }
          const caret: ComposerCaretPosition = {
            kind: "afterSegment",
            segmentIndex: moved.insertedSegmentIndex,
          };
          historyBrowsePassRef.current = false;
          getTabUndoHistory().record(
            { segments: moved.segments, attachments: tab.attachments, caret },
            { source: "structural", forceBreak: true },
          );
          skipNextExternalUndoRecordRef.current = true;
          pendingCaretPositionRef.current = caret;
          focusAfterMountRef.current = true;
          lastSegmentsRef.current = moved.segments;
          lastAttachmentsRef.current = tab.attachments;
          lastSyncedTabIdRef.current = "";
          setDraftSegments(moved.segments);
          setEditorEpoch((n) => n + 1);
        },
        onCancel: () => {
          composerDragCleanupRef.current = null;
          composerDragActiveRef.current = false;
          delete pasteChip.dataset.dragging;
          setComposerDrag(null);
        },
        onClickWithoutDrag: () => {
          expandPasteInDraft(pasteId);
        },
      });
    }
  };

  const handleEditorMouseOver = (event: React.MouseEvent<HTMLDivElement>) => {
    if (composerDragActiveRef.current || !editorWrapRef.current) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const chip = target.closest(".mention-chip") as HTMLElement | null;
    if (chip) {
      if (hoverCloseTimerRef.current) {
        clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      const chipRect = chip.getBoundingClientRect();
      const wrapRect = editorWrapRef.current.getBoundingClientRect();
      const centerLeft = chipRect.left - wrapRect.left + chipRect.width / 2;
      const clampedLeft = Math.max(80, Math.min(wrapRect.width - 80, centerLeft));
      const top = chipRect.top - wrapRect.top - 6;
      const text = chip.dataset.path || chip.dataset.label || chip.textContent || "";
      const kind = (chip.dataset.kind as AttachmentKind) || "file";
      setHoveredChip({ variant: "mention", text, kind, left: clampedLeft, top });
      setCopiedChip(false);
      return;
    }

    const quote = target.closest(".quote-chip") as HTMLElement | null;
    if (quote) {
      if (hoverCloseTimerRef.current) {
        clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      const quoteRect = quote.getBoundingClientRect();
      const wrapRect = editorWrapRef.current.getBoundingClientRect();
      const anchor = computeQuotePopoverAnchor(quoteRect, wrapRect);
      const quoteId = quote.dataset.quoteId || "";
      const text = quote.dataset.quoteText || "";
      if (text) {
        setHoveredChip({ variant: "quote", quoteId, text, anchor });
        setCopiedChip(false);
      }
      return;
    }

    const paste = target.closest(".paste-chip") as HTMLElement | null;
    if (paste) {
      if (hoverCloseTimerRef.current) {
        clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      const pasteRect = paste.getBoundingClientRect();
      const wrapRect = editorWrapRef.current.getBoundingClientRect();
      const anchor = computeQuotePopoverAnchor(pasteRect, wrapRect);
      const pasteId = paste.dataset.pasteId || "";
      const text =
        (pasteId ? resolvePasteText(pasteId) : undefined) ??
        lastSegmentsRef.current.find(
          (seg): seg is Extract<DraftSegment, { type: "paste" }> =>
            seg.type === "paste" && seg.id === pasteId,
        )?.text ??
        paste.dataset.pasteText ??
        "";
      if (pasteId && text) {
        setHoveredChip({ variant: "paste", pasteId, text, anchor });
        setCopiedChip(false);
      }
    }
  };

  const scheduleHoverClose = () => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = setTimeout(() => {
      setHoveredChip(null);
      setCopiedChip(false);
    }, 150);
  };

  const handleEditorMouseOut = (event: React.MouseEvent<HTMLDivElement>) => {
    const fromEl = (event.target as HTMLElement | null)?.closest(
      ".mention-chip, .quote-chip, .paste-chip",
    );
    if (!fromEl) return;
    const toEl = event.relatedTarget as HTMLElement | null;
    if (toEl && fromEl.contains(toEl)) return;
    scheduleHoverClose();
  };

  const copyHoveredChip = async () => {
    if (!hoveredChip) return;
    if (await writeClipboardText(hoveredChip.text)) {
      setCopiedChip(true);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = setTimeout(() => setCopiedChip(false), 1500);
    }
  };

  const filteredSkills = useMemo<SkillItem[]>(() => {
    const list = extensions?.skills ?? [];
    const q = skillQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (skill) =>
        skill.slug.toLowerCase().includes(q) ||
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q),
    );
  }, [extensions?.skills, skillQuery]);

  const plugins: PluginItem[] = extensions?.plugins ?? [];

  const acpModelOption = findAcpConfigOption(otherOptions, "model");
  const acpThoughtOption = findAcpConfigOption(otherOptions, "thought_level");
  const catalogCollaboration = tab.live
    ? otherOptions.find((option) => option.id === "collaboration")
    : undefined;
  const baseAcpExtraOptions = otherOptions.filter(
    (option) =>
      option !== acpModelOption &&
      option !== acpThoughtOption &&
      !(tab.harness === "codex" && option.id === "collaboration"),
  );
  const acpExtraOptions = tab.harness === "codex"
    ? [...baseAcpExtraOptions, catalogCollaboration ?? codexCollaboration]
    : baseAcpExtraOptions;
  const acpModelValue = acpModelOption
    ? tab.live && effectiveAcp.liveHasModel
      ? acpModelOption.currentValue
      : (tab.acpConfig[acpModelOption.id] ?? acpModelOption.currentValue)
    : undefined;
  const acpModelChoice = acpModelOption?.options.find((item) => item.value === acpModelValue);
  const discoveredCatalog = tab.harness === "kimi" || tab.harness === "pi" || tab.harness === "opencode";
  const sameSessionModel = !effectiveAcp.liveHasModel || acpModelOption?.currentValue === acpModelValue;
  const acpThoughtChoices = useMemo(
    () => discoveredCatalog && effectiveAcp.liveHasThought && sameSessionModel
      ? acpThoughtOption?.options ?? []
      : resolveAcpThoughtChoices({
        modelValue: acpModelValue,
        modelName: acpModelChoice?.name,
        rawThoughtOption: acpThoughtOption,
        modelCapabilities: acpCatalogEntry?.modelCapabilities,
        thoughtLevelsByModel: acpCatalogEntry?.thoughtLevelsByModel,
        allowRawForUnknownModel: !discoveredCatalog,
      }),
    [
      acpModelValue,
      acpModelChoice?.name,
      acpThoughtOption,
      acpCatalogEntry?.modelCapabilities,
      acpCatalogEntry?.thoughtLevelsByModel,
      effectiveAcp.liveHasThought,
      discoveredCatalog,
      sameSessionModel,
      lang,
    ],
  );
  const rawAcpThoughtValue = acpThoughtOption
    ? tab.live && effectiveAcp.liveHasThought
      ? acpThoughtOption.currentValue
      : (tab.acpConfig[acpThoughtOption.id] ?? (sameSessionModel ? acpThoughtOption.currentValue : undefined))
    : undefined;
  const acpThoughtValue = acpThoughtChoices.find((item) => item.value === rawAcpThoughtValue)?.value;
  const acpThoughtDefault = acpThoughtChoices.find(
    (item) => item.value === "" || item.value === "default",
  );

  const renderMentionDeckRows = (
    items: MentionDeckItem[],
    activeIdx: number,
    onHoverIdx: (idx: number) => void,
    onSelect: (item: MentionDeckItem) => void,
  ) =>
    items.map((item, index) => {
      const prevKind = index > 0 ? items[index - 1]?.kind : null;
      const showSection = item.kind !== prevKind;
      const active = index === activeIdx;

      if (item.kind === "attachment") {
        const att = item.attachment;
        const displayLabel = attachmentDisplayLabel(att);
        const hasImageThumb = att.kind === "image" && Boolean(att.data && att.mediaType);
        const secondary =
          att.kind === "image" || att.kind === "video"
            ? att.name && att.name !== displayLabel && att.name !== "图片"
              ? att.name
              : formatFileSize(att.size)
            : att.path
              ? att.path.startsWith(`${tab.cwd.replace(/\/+$/, "")}/`)
                ? att.path.slice(tab.cwd.replace(/\/+$/, "").length + 1)
                : att.path
              : formatFileSize(att.size);
        return (
          <div key={item.key}>
            {showSection && <MentionDeckSectionHeader>{msg("当前附件")}</MentionDeckSectionHeader>}
            <MentionDeckOption
              index={index}
              active={active}
              onHover={() => onHoverIdx(index)}
              onActivate={() => onSelect(item)}
              titleAttr={att.path ?? att.name}
              leading={
                hasImageThumb ? (
                  <img
                    src={`data:${att.mediaType};base64,${att.data}`}
                    alt={displayLabel}
                    draggable={false}
                    className="h-[30px] w-[30px] shrink-0 rounded-[9px] border border-line bg-surface object-cover"
                  />
                ) : att.kind === "video" ? (
                  <VideoThumbnail
                    src={att.previewUrl}
                    path={att.path}
                    alt={displayLabel}
                    playIconSize={11}
                    className="h-[30px] w-[30px] shrink-0 rounded-[9px] border border-line"
                  />
                ) : (
                  <MentionDeckBadge
                    tint={
                      att.kind === "image"
                        ? MENTION_DECK_TINTS.image
                        : att.kind === "doc"
                          ? MENTION_DECK_TINTS.doc
                          : MENTION_DECK_TINTS.file
                    }
                  >
                    <KindIcon kind={att.kind} size={15} />
                  </MentionDeckBadge>
                )
              }
              title={<span className="font-mono">{displayLabel}</span>}
              subtitle={secondary ?? undefined}
              meta={msg("附件")}
            />
          </div>
        );
      }

      if (item.kind === "gitChanged") {
        const { file } = item;
        const slashIdx = file.workspaceRelPath.lastIndexOf("/");
        const fileName =
          slashIdx >= 0 ? file.workspaceRelPath.slice(slashIdx + 1) : file.workspaceRelPath;
        const dirName = slashIdx >= 0 ? file.workspaceRelPath.slice(0, slashIdx) : "";
        const subtitle = file.repoName
          ? dirName
            ? `${file.repoName} · ${dirName}`
            : file.repoName
          : dirName || undefined;
        const statusTint =
          file.status === "conflicted"
            ? MENTION_DECK_TINTS.gitConflict
            : file.status === "added" || file.status === "untracked"
              ? MENTION_DECK_TINTS.gitAdded
              : MENTION_DECK_TINTS.git;
        const statusShort =
          file.status === "added"
            ? "A"
            : file.status === "untracked"
              ? "?"
              : file.status === "renamed"
                ? "R"
                : file.status === "conflicted"
                  ? "!"
                  : "M";
        return (
          <div key={item.key}>
            {showSection && (
              <MentionDeckSectionHeader>{msg("Git 改动文件")}</MentionDeckSectionHeader>
            )}
            <MentionDeckOption
              index={index}
              active={active}
              onHover={() => onHoverIdx(index)}
              onActivate={() => onSelect(item)}
              titleAttr={file.workspaceRelPath}
              leading={
                <MentionDeckBadge tint={statusTint}>
                  <IconFileDiff size={15} />
                </MentionDeckBadge>
              }
              title={<span className="font-mono">{fileName}</span>}
              subtitle={subtitle ? <span className="font-mono">{subtitle}</span> : undefined}
              meta={
                <span className="inline-flex items-center gap-1">
                  <span className="font-mono text-[10.5px] font-semibold">{statusShort}</span>
                  <span>{msg("Git 改动")}</span>
                </span>
              }
            />
          </div>
        );
      }

      if (item.kind === "projectFile") {
        const slashIdx = item.relPath.lastIndexOf("/");
        const fileName = slashIdx >= 0 ? item.relPath.slice(slashIdx + 1) : item.relPath;
        const dirName = slashIdx >= 0 ? item.relPath.slice(0, slashIdx) : "";
        const fileKind = inferAttachmentKind(fileName);
        const fileTint =
          fileKind === "video"
            ? MENTION_DECK_TINTS.video
            : fileKind === "image"
              ? MENTION_DECK_TINTS.image
              : fileKind === "doc"
                ? MENTION_DECK_TINTS.doc
                : MENTION_DECK_TINTS.file;
        return (
          <div key={item.key}>
            {showSection && <MentionDeckSectionHeader>{msg("项目文件")}</MentionDeckSectionHeader>}
            <MentionDeckOption
              index={index}
              active={active}
              onHover={() => onHoverIdx(index)}
              onActivate={() => onSelect(item)}
              titleAttr={item.relPath}
              leading={
                <MentionDeckBadge tint={fileTint}>
                  {fileKind === "video" || fileKind === "image" ? (
                    <KindIcon kind={fileKind} size={15} />
                  ) : (
                    <FileTypeBadge fileName={fileName} />
                  )}
                </MentionDeckBadge>
              }
              title={<span className="font-mono">{fileName}</span>}
              subtitle={dirName ? <span className="font-mono">{dirName}</span> : undefined}
              meta={msg("项目文件")}
            />
          </div>
        );
      }

      if (item.kind === "skill") {
        const { skill } = item;
        const subtitle =
          skill.description || (skill.name && skill.name !== skill.slug ? skill.name : undefined);
        return (
          <div key={item.key}>
            {showSection && <MentionDeckSectionHeader>{msg("技能")}</MentionDeckSectionHeader>}
            <MentionDeckOption
              index={index}
              active={active}
              onHover={() => onHoverIdx(index)}
              onActivate={() => onSelect(item)}
              titleAttr={skill.description || `/${skill.slug}`}
              leading={
                <MentionDeckBadge tint={MENTION_DECK_TINTS.skill}>
                  <IconSparkles size={15} />
                </MentionDeckBadge>
              }
              title={<span className="font-mono">/{skill.slug}</span>}
              subtitle={subtitle}
              meta={msg("技能")}
            />
          </div>
        );
      }

      return (
        <div key={item.key}>
          {showSection && <MentionDeckSectionHeader>{msg("快捷操作")}</MentionDeckSectionHeader>}
          <MentionDeckOption
            index={index}
            active={active}
            onHover={() => onHoverIdx(index)}
            onActivate={() => onSelect(item)}
            leading={
              <MentionDeckBadge tint={MENTION_DECK_TINTS.local}>
                <IconPaperclip size={15} />
              </MentionDeckBadge>
            }
            title={msg("选择本地文件…")}
            subtitle={
              allowFiles
                ? rejectsImages(tab)
                  ? msg("上传文件")
                  : msg("上传文件、图片或视频")
                : msg("上传图片")
            }
            meta={msg("本地")}
          />
        </div>
      );
    });

  const plusRootActions = useMemo(() => {
    const actions: {
      id: string;
      tint: string;
      icon: ReactNode;
      title: string;
      subtitle: string;
      meta?: string;
      trailing: "return" | "chevron" | ReactNode;
      onSelect: () => void;
    }[] = [];

    if (allowFiles || allowUploads || (extensions?.skills.length ?? 0) > 0 || tab.attachments.length > 0) {
      actions.push({
        id: "context",
        tint: MENTION_DECK_TINTS.context,
        icon: <IconAt size={15} />,
        title: msg("添加上下文"),
        subtitle: msg("文件、Git 改动、技能与附件"),
        trailing: "chevron",
        onSelect: () => {
          setPlusView("context");
          setContextQuery("");
          setPlusContextIndex(0);
          if (!extensions) void refreshExtensions(tab.cwd || null);
        },
      });
    }

    if (allowUploads) {
      actions.push({
        id: "files",
        tint: MENTION_DECK_TINTS.local,
        icon: <IconPaperclip size={15} />,
        title: msg("文件"),
        subtitle: allowFiles
          ? rejectsImages(tab)
            ? msg("上传文件")
            : msg("上传文件、图片或视频")
          : msg("上传图片"),
        trailing: "return",
        onSelect: () => void handlePickFiles(),
      });
    }

    if (!acpTab) {
      actions.push({
        id: "skills",
        tint: MENTION_DECK_TINTS.skill,
        icon: <IconSparkles size={15} />,
        title: msg("技能"),
        subtitle: msg("选择技能"),
        meta: String(extensions?.skills.length ?? 0),
        trailing: "chevron",
        onSelect: () => {
          setPlusView("skills");
          setSkillQuery("");
          setPlusSkillIndex(0);
          void refreshExtensions(tab.cwd || null);
        },
      });

      actions.push({
        id: "plugins",
        tint: MENTION_DECK_TINTS.plugin,
        icon: <IconPuzzle size={15} />,
        title: msg("插件"),
        subtitle: msg("已安装插件与命令"),
        meta: String(plugins.length),
        trailing: "chevron",
        onSelect: () => {
          setPlusView("plugins");
          void refreshExtensions(tab.cwd || null);
        },
      });

      actions.push({
        id: "plan",
        tint: MENTION_DECK_TINTS.plan,
        icon: <PermissionModeIcon mode="plan" size={15} />,
        title: msg("计划"),
        subtitle: msg("启用计划模式"),
        trailing:
          modeValue === "plan" ? (
            <IconCheckCircle size={15} className="text-blue" />
          ) : (
            "return"
          ),
        onSelect: () => {
          void setMode(modeValue === "plan" ? "default" : "plan");
          setPlusOpen(false);
          restoreEditorFocusAndCaret();
        },
      });
    }

    if (canScheduleCurrentSession) {
      actions.push({
        id: "schedule",
        tint: MENTION_DECK_TINTS.context,
        icon: <IconClock size={15} />,
        title: msg("定时发送"),
        subtitle: msg("在当前会话中按时发送这条消息"),
        trailing: "return",
        onSelect: () => {
          flushPendingStoreSync();
          setPlusOpen(false);
          const state = useApp.getState();
          const source = state.tabs[tab.id];
          const target = source ? scheduleTargetForTab(source, state) : undefined;
          if (!source || !target) return;
          setScheduledDraft({ source, target });
        },
      });
    }

    if (allowSide) {
      actions.push({
        id: "side",
        tint: MENTION_DECK_TINTS.side,
        icon: <IconSideChat size={15} />,
        title: msg("侧边聊天"),
        subtitle: msg("/btw 不污染主上下文"),
        trailing: "return",
        onSelect: () => {
          openSideChat(tab.id);
          setPlusOpen(false);
        },
      });
    }

    return actions;
  }, [
    allowFiles,
    allowUploads,
    allowSide,
    acpTab,
    canScheduleCurrentSession,
    extensions,
    plugins.length,
    tab,
    modeValue,
    handlePickFiles,
    flushPendingStoreSync,
    showToast,
    refreshExtensions,
    restoreEditorFocusAndCaret,
    setMode,
    openSideChat,
    lang,
  ]);

  plusRootActionsRef.current = plusRootActions;

  const placeholderText = !canLaunch
    ? lockReason
    : running
      ? msg("输入后续消息，按 Enter 加入排队…")
      : msg("输入消息，@ 引用文件或附件，/ 使用命令，Shift+Enter 换行");

  return (
    <div
      className="relative flex flex-col gap-2"
      data-main-file-drop={visible ? "" : undefined}
      onDrop={visible ? fileDropHandler(attachBrowserFiles) : undefined}
    >
      {/* Guard locked strip */}
      {!canLaunch && (
        <div className="flex items-center justify-between gap-3 rounded-[12px] border border-warn/30 bg-warn-soft px-3.5 py-2 text-ui-sm">
          <div className="flex min-w-0 items-center gap-2 text-warn">
            <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
            <span className="truncate">{lockReason}</span>
          </div>
          {acpTab ? (
            <button
              type="button"
              disabled={detectingHarnesses}
              onClick={() => isPluginId(tab.harness)
                ? useApp.getState().setSettingsOpen(true, "harness-plugins")
                : void useApp.getState().refreshEnvironments()}
              className="shrink-0 rounded-lg border border-warn/40 bg-surface-elevated px-2.5 py-1 text-ui-sm font-medium text-ink transition-colors hover:bg-hover disabled:opacity-60"
            >
              {isPluginId(tab.harness) ? msg("管理插件") : detectingHarnesses ? msg("检测中…") : msg("重新检测")}
            </button>
          ) : claudeAction === "open-guard" ? (
            <button
              type="button"
              onClick={() => void bridge.openGuardApp().catch((error: { message?: string }) => showToast(error.message ?? String(error), "warn"))}
              className="shrink-0 rounded-lg border border-warn/40 bg-surface-elevated px-2.5 py-1 text-ui-sm font-medium text-ink transition-colors hover:bg-hover"
            >
              {msg("打开 ClaudeGuard")}
            </button>
          ) : claudeAction === "claude-settings" ? (
            <button
              type="button"
              onClick={() => useApp.getState().setSettingsOpen(true, "claude")}
              className="shrink-0 rounded-lg border border-warn/40 bg-surface-elevated px-2.5 py-1 text-ui-sm font-medium text-ink transition-colors hover:bg-hover"
            >
              {msg("打开 Claude 设置")}
            </button>
          ) : null}
        </div>
      )}

      {/* Queued follow-up messages */}
      <QueuedPromptsDock
        tabId={tab.id}
        cwd={tab.cwd}
        running={running}
        canLaunch={canLaunch}
        allowImages={!rejectsImages(tab)}
        allowFiles={allowFiles}
        queuedPrompts={tab.queuedPrompts}
        queuedIds={tab.task?.queuedIds}
        queuedImages={tab.task?.queuedImages}
        queuedAttachments={tab.task?.queuedAttachments}
        injectedPrompts={tab.injectedPrompts}
        injectedImages={tab.injectedImages}
        injectedAttachments={tab.injectedAttachments}
        onSteerNow={(index, queueId) => void sendQueuedNow(index, tab.id, queueId)}
        onUpdate={(index, text, attachments, queueId) =>
          updateQueuedPrompt(index, text, tab.id, undefined, attachments, queueId)
        }
        onRemove={(index, queueId) => removeQueuedPrompt(index, tab.id, queueId)}
        onToast={showToast}
      />

      {/* Prompt suggestion chip */}
      {!acpTab && tab.chat.promptSuggestion && !running && !blocked && (
        <button
          type="button"
          onClick={handleAcceptSuggestion}
          title={canLaunch ? msg("点击直接发送，或在空输入框按 Tab 填入编辑") : msg("点击填入输入框")}
          className="group flex w-full items-center gap-2 rounded-[10px] border border-line bg-surface/75 px-3 py-1.5 text-left text-ui-sm transition-colors hover:border-line-strong hover:bg-hover"
        >
          <IconSparkles size={13} className="shrink-0 text-blue" />
          <span className="shrink-0 font-medium text-muted">{msg("建议：")}</span>
          <span className="min-w-0 flex-1 truncate text-ink/90 group-hover:text-ink">
            {tab.chat.promptSuggestion}
          </span>
          <span className="shrink-0 rounded border border-line bg-canvas px-1.5 py-px text-code-sm text-subtle">
            {msg("Tab 填入")}
          </span>
        </button>
      )}

      {/* @ / Mention Deck Autocomplete Popup */}
      {trigger && activeSuggestionCount > 0 && (
        <div
          ref={suggestionListRef}
          className="mention-deck__menu absolute bottom-full left-0 z-30 mb-2 w-full max-w-[460px]"
        >
          <MentionDeckList
            activeIndex={selectedIndex}
            itemCount={activeSuggestionCount}
            ariaLabel={trigger.kind === "at" ? msg("选择文件或附件") : msg("选择命令或技能")}
            className="max-h-[300px]"
          >
            {trigger.kind === "at" ? (
              renderMentionDeckRows(
                atSuggestions,
                selectedIndex,
                setSelectedIndex,
                chooseAtSuggestion,
              )
            ) : (
              <>
                <MentionDeckSectionHeader>{msg("命令与技能")}</MentionDeckSectionHeader>
                {slashSuggestions.map((item, index) => (
                  <MentionDeckOption
                    key={item.key}
                    index={index}
                    active={index === selectedIndex}
                    onHover={() => setSelectedIndex(index)}
                    onActivate={() => chooseSlashSuggestion(item)}
                    leading={
                      <MentionDeckBadge tint={MENTION_DECK_TINTS.skill}>
                        <IconSparkles size={15} />
                      </MentionDeckBadge>
                    }
                    title={<span className="font-mono">/{item.name}</span>}
                    subtitle={item.description || undefined}
                    meta={item.badge}
                  />
                ))}
              </>
            )}
          </MentionDeckList>
        </div>
      )}

      {/* Main Kimi Code Composer Card */}
      <div
        data-file-drop={fileDropZoneTone(isDragging, allowUploads)}
        className="composer-card file-drop-zone relative isolate px-4 pb-2 pt-3.5"
      >
        {visible && <ComposerWeather quiet={tab.chat.items.length > 0 || !canLaunch || running} cover={mascotCover} />}
        {visible && <ComposerMascot tab={tab} running={running} cover={mascotCover} />}
        <FileDropHint
          active={isDragging}
          supportsFiles={allowFiles}
          supportsImages={allowImages}
        />

        {/* Top Attachment Tray */}
        {tab.attachments.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2.5">
            {tab.attachments.map((att) => {
              const displayLabel = attachmentDisplayLabel(att);
              const sizeText = formatFileSize(att.size);
              const canPreviewImage = att.kind === "image" && Boolean(att.data && att.mediaType);
              return (
                <div
                  key={att.id}
                  onMouseDown={(event) => startTrayAttachmentDrag(event, att)}
                  className="group relative"
                >
                  {att.kind === "image" ? (
                    <div
                      onDoubleClick={
                        canPreviewImage
                          ? (event) => {
                              event.stopPropagation();
                              setPreviewMediaId(att.id);
                            }
                          : undefined
                      }
                      title={
                        canPreviewImage
                          ? att.name && att.name !== displayLabel && att.name !== "图片"
                            ? msg("{label} · {name}（双击预览）", { label: displayLabel, name: att.name })
                            : msg("{label}（双击预览）", { label: displayLabel })
                          : att.name
                      }
                      className="continuous-media relative h-16 w-16 cursor-default select-none overflow-hidden rounded-[12px] border border-line bg-surface"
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
                    </div>
                  ) : att.kind === "video" ? (
                    <VideoThumbnail
                      src={att.previewUrl}
                      path={att.path}
                      alt={displayLabel}
                      playIconSize={18}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        setPreviewMediaId(att.id);
                      }}
                      title={
                        att.name && att.name !== displayLabel
                          ? msg("{label} · {name}（双击预览）", { label: displayLabel, name: att.name })
                          : msg("{label}（双击预览）", { label: displayLabel })
                      }
                      className="continuous-media h-16 w-16 cursor-default rounded-[12px] border border-line"
                      badge={
                        <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/75 px-1.5 font-mono text-[10px] leading-[15px] text-white">
                          {att.index}
                        </span>
                      }
                    />
                  ) : (
                    <MentionDeckChip
                      title={att.path ?? att.name}
                      leading={
                        <MentionDeckBadge
                          size="sm"
                          tint={
                            att.kind === "doc"
                              ? MENTION_DECK_TINTS.doc
                              : MENTION_DECK_TINTS.file
                          }
                        >
                          <FileTypeBadge fileName={att.name} />
                        </MentionDeckBadge>
                      }
                      label={att.name}
                      meta={sizeText ?? undefined}
                    />
                  )}

                  {/* Hover Action Overlay (@ mention + Trash) */}
                  <div
                    onDoubleClick={(e) => e.stopPropagation()}
                    className="absolute -right-1.5 -top-1.5 z-10 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <button
                      type="button"
                      aria-label={msg("提及{label}", { label: displayLabel })}
                      title={msg("在光标处 @ 提及（可多次添加）")}
                      onMouseDown={(e) => e.preventDefault()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={() => insertMentionAtCaret(att)}
                      className="flex h-5 w-5 items-center justify-center rounded-full border border-line-strong bg-surface-elevated text-ink shadow-sm transition-colors hover:border-blue hover:bg-blue hover:text-white"
                    >
                      <IconAt size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label={msg("移除附件")}
                      title={msg("移除")}
                      onMouseDown={(e) => e.preventDefault()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={() => {
                        flushPendingStoreSync();
                        removeAttachment(att.id);
                      }}
                      className="flex h-5 w-5 items-center justify-center rounded-full border border-line-strong bg-surface-elevated text-muted shadow-sm transition-colors hover:border-danger hover:bg-danger hover:text-white"
                    >
                      <IconTrash size={11} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Rich ContentEditable Editor + Chip Hover Tooltip + Drag Drop Indicator */}
        <div ref={editorWrapRef} className="relative grid min-w-0">
          {hoveredChip && !composerDrag && (
            hoveredChip.variant === "quote" ? (
              <QuoteHoverPopover
                text={hoveredChip.text}
                anchor={hoveredChip.anchor}
                copied={copiedChip}
                onCopy={() => void copyHoveredChip()}
                onRemove={
                  hoveredChip.quoteId
                    ? () => removeQuoteFromDraft(hoveredChip.quoteId)
                    : undefined
                }
                onMouseEnter={() => {
                  if (hoverCloseTimerRef.current) {
                    clearTimeout(hoverCloseTimerRef.current);
                    hoverCloseTimerRef.current = null;
                  }
                }}
                onMouseLeave={scheduleHoverClose}
              />
            ) : hoveredChip.variant === "paste" ? (
              <PasteHoverPopover
                text={hoveredChip.text}
                anchor={hoveredChip.anchor}
                copied={copiedChip}
                onExpand={() => expandPasteInDraft(hoveredChip.pasteId)}
                onCopy={() => void copyHoveredChip()}
                onRemove={() => removePasteFromDraft(hoveredChip.pasteId)}
                onMouseEnter={() => {
                  if (hoverCloseTimerRef.current) {
                    clearTimeout(hoverCloseTimerRef.current);
                    hoverCloseTimerRef.current = null;
                  }
                }}
                onMouseLeave={scheduleHoverClose}
              />
            ) : (
              <div
                onMouseEnter={() => {
                  if (hoverCloseTimerRef.current) {
                    clearTimeout(hoverCloseTimerRef.current);
                    hoverCloseTimerRef.current = null;
                  }
                }}
                onMouseLeave={scheduleHoverClose}
                style={{ left: `${hoveredChip.left}px`, top: `${hoveredChip.top}px` }}
                className="popover-panel absolute z-30 flex max-w-[340px] -translate-x-1/2 -translate-y-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[12px]"
              >
                <span className="shrink-0 text-muted">
                  <KindIcon kind={hoveredChip.kind} size={13} />
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-ink" title={hoveredChip.text}>
                  {hoveredChip.text}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={msg("复制路径")}
                    title={msg("复制")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void copyHoveredChip()}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    {copiedChip ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
                  </button>
                </div>
              </div>
            )
          )}

          {composerDrag?.indicator && (
            <div
              aria-hidden="true"
              style={{
                left: `${composerDrag.indicator.left}px`,
                top: `${composerDrag.indicator.top}px`,
                height: `${composerDrag.indicator.height}px`,
              }}
              className="pointer-events-none absolute z-30 w-[2px] -translate-x-1/2 rounded-full bg-blue shadow-[0_0_6px_var(--blue)]"
            >
              <span className="absolute -left-[2.5px] -top-[2.5px] h-[7px] w-[7px] rounded-full bg-blue" />
            </div>
          )}

          <div
            key={`${tab.id}:${editorEpoch}`}
            ref={editorRef}
            contentEditable
            autoCorrect="off"
            autoCapitalize="off"
            role="textbox"
            aria-multiline="true"
            aria-label={msg("消息输入框")}
            spellCheck={false}
            onInput={(event) => {
              if (isComposingRef.current || suppressInputSyncRef.current) return;
              const nativeInputType = (event.nativeEvent as InputEvent | undefined)?.inputType;
              if (nativeInputType === "insertFromPaste" || nativeInputType === "insertFromDrop") {
                pendingInputSourceRef.current = "paste";
              } else if (nativeInputType === "deleteByCut") {
                pendingInputSourceRef.current = "cut";
              } else {
                pendingInputSourceRef.current = "input";
              }
              scheduleOrSyncInput();
              refreshTrigger();
            }}
            onCompositionStart={() => {
              ime.onCompositionStart();
              historyBrowsePassRef.current = false;
              setShowPlaceholder(false);
            }}
            onCompositionEnd={() => {
              ime.onCompositionEnd();
              syncDomToStore("ime");
              refreshTrigger();
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => {
              if (event.key === "Escape") {
                return;
              }
              if (
                trigger &&
                activeSuggestionCount > 0 &&
                (event.key === "ArrowUp" ||
                  event.key === "ArrowDown" ||
                  event.key === "Enter" ||
                  event.key === "Tab")
              ) {
                return;
              }
              refreshTrigger();
            }}
            onMouseDown={handleEditorMouseDown}
            onMouseUp={refreshTrigger}
            onFocus={() => {
              editorFocusedRef.current = true;
              saveCaretPosition();
            }}
            onBlur={() => {
              editorFocusedRef.current = false;
              flushPendingStoreSync();
            }}
            onCopy={onCopy}
            onCut={onCut}
            onPaste={onPaste}
            onMouseOver={handleEditorMouseOver}
            onMouseOut={handleEditorMouseOut}
            className="col-start-1 row-start-1 max-h-[240px] min-h-[24px] min-w-0 w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-prose leading-[1.6] text-ink outline-none"
          />
          {showPlaceholder && (
            <div
              aria-hidden="true"
              className="pointer-events-none col-start-1 row-start-1 min-w-0 select-none whitespace-pre-wrap break-words text-prose leading-[1.6] text-subtle"
            >
              {placeholderText}
            </div>
          )}
        </div>

        {/* Hidden browser fallback file input */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={!allowFiles ? "image/*" : undefined}
          hidden
          onChange={(event) => {
            if (event.target.files) void attachBrowserFiles(event.target.files);
            event.target.value = "";
            restoreEditorFocusAndCaret();
          }}
        />

        {/* Bottom Toolbar (exact Kimi Code layout) */}
        <div className="file-drop-yield mt-3.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          {/* Left Controls */}
          <div className="-ml-1.5 flex min-w-0 items-center gap-0.5">
            {/* Single circular + button */}
            <div ref={plusRootRef} hidden={acpTab && !allowUploads && !allowSide && !allowFiles} className="relative shrink-0">
              <button
                type="button"
                title={msg("添加")}
                aria-label={msg("添加")}
                onClick={(event) => {
                  const next = !plusOpen;
                  if (next) event.currentTarget.focus();
                  setPlusOpen(next);
                  setPlusView("root");
                  setPlusActiveIndex(0);
                  setContextQuery("");
                  setPlusContextIndex(0);
                  setSkillQuery("");
                  setPlusSkillIndex(0);
                  setModelOpen(false);
                  setUsageOpen(false);
                  if (next && !extensions) {
                    void refreshExtensions(tab.cwd || null);
                  }
                }}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  plusOpen
                    ? "bg-active text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconPlus size={16} />
              </button>

              {plusOpen && (
                <div
                  className={`mention-deck__menu absolute bottom-full left-0 z-30 mb-2 ${
                    plusView === "context" ? "w-[360px] max-w-[calc(100vw-32px)]" : "w-[310px] max-w-[calc(100vw-32px)]"
                  }`}
                >
                  {plusView === "root" && (
                    <MentionDeckList
                      activeIndex={Math.min(plusActiveIndex, Math.max(0, plusRootActions.length - 1))}
                      itemCount={plusRootActions.length}
                      role="menu"
                      ariaLabel={msg("添加")}
                    >
                      {plusRootActions.map((action, index) => (
                        <div key={action.id}>
                          {action.id === "plan" && (
                            <div className="mx-2 my-1 border-t border-line/80" />
                          )}
                          <MentionDeckOption
                            index={index}
                            active={index === plusActiveIndex}
                            onHover={() => setPlusActiveIndex(index)}
                            onActivate={action.onSelect}
                            leading={
                              <MentionDeckBadge tint={action.tint}>
                                {action.icon}
                              </MentionDeckBadge>
                            }
                            title={action.title}
                            subtitle={action.subtitle}
                            meta={action.meta}
                            trailing={action.trailing}
                          />
                        </div>
                      ))}
                    </MentionDeckList>
                  )}

                  {plusView === "context" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setPlusView("root");
                            setPlusActiveIndex(0);
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          aria-label={msg("返回")}
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-ui font-medium text-ink">{msg("添加上下文")}</span>
                      </div>
                      <div className="flex items-center gap-2 rounded-[10px] border border-line bg-canvas/80 px-2.5 py-1.5">
                        <IconAt size={14} className="shrink-0 text-muted" />
                        <input
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          type="text"
                          value={contextQuery}
                          onChange={(e) => setContextQuery(e.target.value)}
                          onCompositionStart={plusSearchIme.onCompositionStart}
                          onCompositionEnd={plusSearchIme.onCompositionEnd}
                          onKeyDown={(e) => {
                            if (plusSearchIme.isImeEvent(e)) return;
                            if (e.key === "ArrowDown" && plusContextItems.length > 0) {
                              e.preventDefault();
                              setPlusContextIndex((i) => (i + 1) % plusContextItems.length);
                            } else if (e.key === "ArrowUp" && plusContextItems.length > 0) {
                              e.preventDefault();
                              setPlusContextIndex(
                                (i) => (i - 1 + plusContextItems.length) % plusContextItems.length,
                              );
                            } else if (e.key === "Enter" && plusContextItems[plusContextIndex]) {
                              e.preventDefault();
                              chooseContextFromPlus(plusContextItems[plusContextIndex]);
                            }
                          }}
                          placeholder={msg("搜索文件、Git 改动、技能…")}
                          autoFocus
                          className="w-full bg-transparent text-ui-sm text-ink outline-none placeholder:text-subtle"
                        />
                      </div>
                      {plusContextItems.length === 0 ? (
                        <div className="px-2.5 py-5 text-center text-ui-sm text-muted">
                          {msg("暂无匹配的上下文")}
                        </div>
                      ) : (
                        <MentionDeckList
                          activeIndex={plusContextIndex}
                          itemCount={plusContextItems.length}
                          ariaLabel={msg("添加上下文")}
                          className="max-h-[280px]"
                        >
                          {renderMentionDeckRows(
                            plusContextItems,
                            plusContextIndex,
                            setPlusContextIndex,
                            chooseContextFromPlus,
                          )}
                        </MentionDeckList>
                      )}
                    </div>
                  )}

                  {plusView === "skills" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setPlusView("root");
                            setPlusActiveIndex(0);
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          aria-label={msg("返回")}
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-ui font-medium text-ink">{msg("技能")}</span>
                      </div>
                      <div className="flex items-center gap-2 rounded-[10px] border border-line bg-canvas/80 px-2.5 py-1.5">
                        <IconSearch size={13} className="shrink-0 text-muted" />
                        <input
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          type="text"
                          value={skillQuery}
                          onChange={(e) => setSkillQuery(e.target.value)}
                          onCompositionStart={plusSearchIme.onCompositionStart}
                          onCompositionEnd={plusSearchIme.onCompositionEnd}
                          onKeyDown={(e) => {
                            if (plusSearchIme.isImeEvent(e)) return;
                            if (e.key === "ArrowDown" && filteredSkills.length > 0) {
                              e.preventDefault();
                              setPlusSkillIndex((i) => (i + 1) % filteredSkills.length);
                            } else if (e.key === "ArrowUp" && filteredSkills.length > 0) {
                              e.preventDefault();
                              setPlusSkillIndex(
                                (i) => (i - 1 + filteredSkills.length) % filteredSkills.length,
                              );
                            } else if (e.key === "Enter" && filteredSkills[plusSkillIndex]) {
                              e.preventDefault();
                              insertSlashCommandFromMenu(filteredSkills[plusSkillIndex].slug);
                            }
                          }}
                          placeholder={msg("搜索技能...")}
                          autoFocus
                          className="w-full bg-transparent text-ui-sm text-ink outline-none placeholder:text-subtle"
                        />
                      </div>
                      {filteredSkills.length === 0 ? (
                        <div className="px-2.5 py-5 text-center text-ui-sm text-muted">
                          {msg("暂无匹配的技能")}
                        </div>
                      ) : (
                        <MentionDeckList
                          activeIndex={Math.min(plusSkillIndex, Math.max(0, filteredSkills.length - 1))}
                          itemCount={filteredSkills.length}
                          ariaLabel={msg("技能")}
                          className="max-h-[260px]"
                        >
                          {filteredSkills.map((skill, idx) => (
                            <MentionDeckOption
                              key={`${skill.scope}:${skill.slug}`}
                              index={idx}
                              active={idx === plusSkillIndex}
                              onHover={() => setPlusSkillIndex(idx)}
                              onActivate={() => insertSlashCommandFromMenu(skill.slug)}
                              leading={
                                <MentionDeckBadge tint={MENTION_DECK_TINTS.skill}>
                                  <IconSparkles size={15} />
                                </MentionDeckBadge>
                              }
                              title={<span className="font-mono">/{skill.slug}</span>}
                              subtitle={
                                skill.description ||
                                (skill.name && skill.name !== skill.slug ? skill.name : undefined)
                              }
                              meta={SCOPE_LABELS[skill.scope] ?? skill.scope}
                            />
                          ))}
                        </MentionDeckList>
                      )}
                    </div>
                  )}

                  {plusView === "plugins" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setPlusView("root");
                            setPlusActiveIndex(0);
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          aria-label={msg("返回")}
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-ui font-medium text-ink">{msg("插件与命令")}</span>
                      </div>
                      <div className="max-h-[280px] space-y-1.5 overflow-y-auto px-0.5 py-0.5">
                        {plugins.length === 0 ? (
                          <div className="px-2.5 py-5 text-center text-ui-sm text-muted">
                            {msg("暂未安装插件")}
                          </div>
                        ) : (
                          plugins.map((plugin) => (
                            <div
                              key={plugin.id}
                              className="rounded-[12px] bg-surface/65 p-2.5 ring-1 ring-line/80 transition-colors hover:bg-hover/40"
                            >
                              <div className="flex items-center gap-2.5">
                                <MentionDeckBadge size="sm" tint={MENTION_DECK_TINTS.plugin}>
                                  <IconPuzzle size={13} />
                                </MentionDeckBadge>
                                <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">
                                  {plugin.name}
                                </span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <span className="rounded-md bg-surface-elevated px-1.5 py-0.5 text-code-sm text-muted">
                                    v{plugin.version}
                                  </span>
                                  <span className="rounded-md bg-surface-elevated px-1.5 py-0.5 text-ui-xs text-muted">
                                    {SCOPE_LABELS[plugin.scope] ?? plugin.scope}
                                  </span>
                                </div>
                              </div>
                              {plugin.description && (
                                <div className="mt-1.5 line-clamp-2 text-ui-xs leading-snug text-muted">
                                  {plugin.description}
                                </div>
                              )}
                              {(plugin.commands.length > 0 || plugin.skills.length > 0) && (
                                <div className="mt-2 flex flex-wrap gap-1">
                                  {plugin.commands.map((cmd) => (
                                    <button
                                      key={cmd.invocation}
                                      type="button"
                                      title={cmd.description}
                                      onClick={() => insertSlashCommandFromMenu(cmd.invocation)}
                                      className="rounded-md bg-surface-elevated px-2 py-0.5 font-mono text-code-sm text-ink ring-1 ring-line transition-colors hover:bg-hover"
                                    >
                                      {cmd.invocation.startsWith("/")
                                        ? cmd.invocation
                                        : `/${cmd.invocation}`}
                                    </button>
                                  ))}
                                  {plugin.skills.map((skill) => (
                                    <button
                                      key={skill.slug}
                                      type="button"
                                      title={skill.description}
                                      onClick={() => insertSlashCommandFromMenu(skill.slug)}
                                      className="rounded-md bg-blue-soft px-2 py-0.5 font-mono text-code-sm text-blue transition-opacity hover:opacity-85"
                                    >
                                      /{skill.slug}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {isUntouchedNewChat(tab) ? (
              <PillMenu
                icon={<HarnessIcon id={tab.harness} size={14} />}
                label={harnessLabel(tab.harness)}
                value={tab.harness}
                options={HARNESSES.map((h) => ({ value: h.id, label: h.label, icon: <HarnessIcon id={h.id} size={14} />,
                  ...(harnessStatuses[h.id]?.installed === false ? { disabled: true, description: msg("未安装") } : {}) }))}
                onChange={(value) => setHarness(value as HarnessId)}
              />
            ) : (
              <span title={msg("会话已绑定 {harness}，新建会话可切换", { harness: harnessLabel(tab.harness) })} className={`${PILL_TRIGGER_CLASS} text-muted`}>
                <HarnessIcon id={tab.harness} size={14} />
                {harnessLabel(tab.harness)}
              </span>
            )}
            {acpTab ? (modeOption ? (() => {
              const requestedMode = tab.acpConfig[modeOption.id] ?? tab.acpConfig.mode;
              const modeVal = tab.live && tab.acpSkipPermissions ? ACP_TURBO_MODE
                : tab.live && effectiveAcp.liveHasMode ? modeOption.currentValue
                  : requestedMode ?? modeOption.currentValue;
              const inLiveTurbo = tab.live && modeVal === ACP_TURBO_MODE;
              const liveBusy = tab.live && (running || blocked);
              const lockTrigger = switchingMode || ((inLiveTurbo || tab.harness === "codex") && liveBusy);
              const allowFollowCli = tab.harness === "kimi" && !tab.live && !tab.chat.sessionId;
              return (
                <AcpOptionPill
                  harness={tab.harness}
                  option={modeOption}
                  value={modeVal}
                  includeTurbo={tab.harness === "antigravity" && !liveBusy}
                  allowFollowCli={allowFollowCli}
                  followingCli={allowFollowCli && !requestedMode}
                  disabled={lockTrigger}
                  busy={switchingMode}
                  title={inLiveTurbo && liveBusy ? msg("运行中暂不可切换出全放行模式") : undefined}
                  onChange={async (value) => {
                    if (tab.harness === "codex" && value === "full" && !await confirmCodexFullAccess(false)) return;
                    if ((useApp.getState().activeTabId ?? useApp.getState().welcomeTab.id) !== tab.id) return;
                    await setAcpConfig(modeOption.id, value);
                  }}
                />
              );
            })() : null) : (
            <PillMenu
              icon={<PermissionModeIcon mode={modeValue} size={14} />}
              label={modeLabel}
              value={modeValue}
              options={modeOptions}
              warn={modeValue === "bypass"}
              triggerClassName={`${PILL_TRIGGER_CLASS} min-w-0 max-w-[120px] whitespace-nowrap transition-colors hover:bg-hover ${permissionModeTone(modeValue)}`}
              onChange={(value) => void setMode(value as UiMode)}
            />
            )}
          </div>

          {/* Right Controls */}
          <div className="ml-auto -mr-1.5 flex min-w-0 max-w-full items-center gap-0.5">
            {/* Context Window & Usage Quota Popover */}
            <ContextUsageTrigger
              tab={tab}
              open={usageOpen}
              canCompact={!!tab.chat.sessionId && tab.chat.status === "idle" && allowCompact && !running && !blocked && canLaunch}
              onToggle={() => {
                setUsageOpen((prev) => !prev);
                setPlusOpen(false);
                setModelOpen(false);
              }}
              onClose={() => setUsageOpen(false)}
              onCompact={() => {
                setUsageOpen(false);
                void useApp.getState().compactContext(tab.id);
              }}
            />

            {/* Unified Model + Effort Trigger */}
            {acpTab ? (
              <>
                {acpExtraOptions.map((option) => (
                  <AcpOptionPill
                    key={option.id}
                    harness={tab.harness}
                    option={option}
                    value={
                      tab.live
                        ? option.currentValue
                        : (tab.acpConfig[option.id] ?? option.currentValue)
                    }
                    disabled={tab.harness === "codex" && option.id === "collaboration" && (running || blocked)}
                    title={tab.harness === "codex" && option.id === "collaboration" ? msg("协作模式") : undefined}
                    onChange={(value) => void setAcpConfig(option.id, value)}
                  />
                ))}
                {(acpModelOption || acpThoughtOption) && (
                  <UnifiedModelEffortPill
                    modelLabel={
                      acpModelOption && acpModelValue
                        ? acpOptionValueLabel(acpModelOption, acpModelValue)
                        : (acpModelOption ? msg("跟随 CLI") : harnessLabel(tab.harness))
                    }
                    modelValue={acpModelValue}
                    modelOptions={
                      acpModelOption
                        ? acpModelOption.options.map((item) => ({
                            value: item.value,
                            label: acpOptionValueLabel(acpModelOption, item.value),
                            ...(item.description ? { description: item.description } : {}),
                          }))
                        : []
                    }
                    onModelChange={
                      acpModelOption
                        ? (value) => void setAcpConfig(acpModelOption.id, value)
                        : undefined
                    }
                    effortLabel={
                      acpThoughtOption && acpThoughtChoices.length > 0 && acpThoughtValue !== undefined
                        ? acpOptionValueLabel(acpThoughtOption, acpThoughtValue)
                        : undefined
                    }
                    effortValue={acpThoughtValue}
                    effortOptions={
                      acpThoughtOption && acpThoughtChoices.length > 0
                        ? acpThoughtChoices.map((item) => ({
                            value: item.value,
                            label: acpOptionValueLabel(acpThoughtOption, item.value),
                            ...(item.description ? { description: item.description } : {}),
                          }))
                        : []
                    }
                    onEffortChange={
                      acpThoughtOption && acpThoughtChoices.length > 0
                        ? (value) => void setAcpConfig(acpThoughtOption.id, value)
                        : undefined
                    }
                    onEffortReset={
                      acpThoughtOption && acpThoughtDefault
                        ? () => void setAcpConfig(acpThoughtOption.id, acpThoughtDefault.value)
                        : undefined
                    }
                    effortResetDisabled={
                      acpThoughtDefault ? acpThoughtValue === acpThoughtDefault.value : false
                    }
                    disabled={tab.live && tab.chat.status === "starting" && !tab.chat.acp}
                    open={modelOpen}
                    onOpenChange={(next) => {
                      setModelOpen(next);
                      if (next) {
                        setPlusOpen(false);
                        setUsageOpen(false);
                      }
                    }}
                  />
                )}
              </>
            ) : (
              <UnifiedModelEffortPill
                modelLabel={model?.displayName ?? msg("默认")}
                modelValue={model?.value}
                modelOptions={models.map((item) => ({
                  value: item.value,
                  label: item.displayName,
                  ...(item.description ? { description: item.description } : {}),
                }))}
                onModelChange={(value) => void setModel(value)}
                effortLabel={
                  effortLevels.length > 0 && tab.effort
                    ? (EFFORT_LABELS[tab.effort] ?? tab.effort)
                    : undefined
                }
                effortValue={tab.effort ?? ""}
                effortOptions={
                  effortLevels.length > 0
                    ? [
                        { value: "", label: msg("默认") },
                        ...effortLevels.map((level) => ({
                          value: level,
                          label: EFFORT_LABELS[level] ?? level,
                        })),
                      ]
                    : []
                }
                onEffortChange={(nextEffort) => void setEffort(nextEffort || null)}
                onEffortReset={() => void setEffort(null)}
                effortResetDisabled={!tab.effort}
                open={modelOpen}
                onOpenChange={(next) => {
                  setModelOpen(next);
                  if (next) {
                    setPlusOpen(false);
                    setUsageOpen(false);
                  }
                }}
              />
            )}

            {/* Circular Send / Queue + Stop Controls */}
            <div className="ml-1.5 flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={submitMode === "disabled" && !softDisabled}
                aria-disabled={softDisabled ? true : undefined}
                onClick={handleSubmit}
                aria-label={running && !isBtwDraft ? msg("加入排队") : msg("发送")}
                title={
                  submitMode === "images_unsupported"
                    ? msg("此运行环境不支持图片")
                    : !canLaunch
                      ? lockReason
                      : blocked
                        ? msg("请先处理当前的确认请求")
                        : running && !isBtwDraft
                          ? msg("加入排队 (Enter)")
                          : msg("发送 (Enter)")
                }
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
                  onClick={() => void stop()}
                  aria-label={msg("停止")}
                  title={msg("停止")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-[background-color,transform] hover:bg-active active:scale-[0.94]"
                >
                  <IconStop size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {scheduledDraft && (
        <ScheduleEditor
          source={scheduledDraft.source}
          target={scheduledDraft.target}
          close={() => setScheduledDraft(null)}
          seed={scheduleSeed(scheduledDraft.source)}
          onSaved={() => {
            const state = useApp.getState();
            const current = state.tabs[scheduledDraft.source.id];
            if (current && current.segments === scheduledDraft.source.segments &&
                current.attachments === scheduledDraft.source.attachments && current.images === scheduledDraft.source.images &&
                current.draft === scheduledDraft.source.draft) {
              mainComposerUndoRegistry.delete(current.id);
              state.applyComposerUndoSnapshot(current.id, [], []);
            }
            showToast(msg("已添加到定时消息，将按时发送到当前会话"));
          }} />
      )}

      {composerDrag &&
        createPortal(
          <div
            aria-hidden="true"
            style={{
              left: `${Math.min(window.innerWidth - 16, composerDrag.pointerX + 12)}px`,
              top: `${Math.min(window.innerHeight - 16, composerDrag.pointerY + 12)}px`,
            }}
            className="popover-panel pointer-events-none fixed z-50"
          >
            {composerDrag.kind === "editor-quote" ? (
              <div className="flex max-w-[260px] items-center gap-1.5 rounded-[9px] px-2 py-1 text-ui-xs text-blue">
                <QuoteChipIcon size={12} className="opacity-85" />
                <QuotePreviewText text={composerDrag.label} />
              </div>
            ) : composerDrag.kind === "editor-paste" ? (
              <div className="flex max-w-[240px] items-center gap-1.5 rounded-[9px] px-2 py-1 text-ui-xs text-ink">
                <PasteChipIcon size={12} className="opacity-75" />
                <span className="truncate">{composerDrag.label}</span>
              </div>
            ) : (
              <div className="flex max-w-[240px] items-center gap-1.5 rounded-[9px] px-2 py-1 font-mono text-ui-xs text-blue">
                {composerDrag.thumbSrc ? (
                  <img
                    src={composerDrag.thumbSrc}
                    alt=""
                    draggable={false}
                    className="h-5 w-5 shrink-0 rounded-[4px] border border-line object-cover"
                  />
                ) : (
                  <KindIcon kind={composerDrag.attachmentKind ?? "file"} size={13} />
                )}
                <span className="truncate">@{composerDrag.label}</span>
              </div>
            )}
          </div>,
          document.body,
        )}

      {previewIndex >= 0 && (
        <MediaLightbox
          items={previewableMedia}
          index={previewIndex}
          onChangeIndex={(nextIdx) => {
            const target = previewableMedia[nextIdx];
            if (target) setPreviewMediaId(target.id);
          }}
          onClose={() => setPreviewMediaId(null)}
        />
      )}
    </div>
  );
}
