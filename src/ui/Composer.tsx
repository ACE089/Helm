import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  bridge,
  type PluginItem,
  type SkillItem,
  type UiMode,
} from "../bridge";
import { msg, useUiLanguage } from "../locale";
import { rejectsImages, acpMissingReason, canLaunchClaude, claudeUnavailableAction, claudeUnavailableReason, useApp, type TabState } from "../app-store";
import {
  ACP_TURBO_MODE,
  HARNESSES,
  hasCapability,
  isPluginId,
  supportsCompact,
  acpOptionValueDescription,
  acpOptionValueLabel,
  harnessLabel,
  isAcp,
  type HarnessId,
} from "../harness";
import { codexCollaboration, codexMode, confirmCodexFullAccess } from "../codex";
import {
  clampThoughtLevel,
  findAcpConfigOption,
  resolveAcpThoughtChoices,
  resolveEffectiveAcpOptions,
} from "../chat/acp-thought";
import type { AcpConfigOption } from "../bridge/types";
import type { UserImage } from "../chat/types";
import { isUntouchedNewChat } from "../provider/model-catalog";
import { resolveCatalogModels } from "../provider/model-catalog";
import { SCOPE_LABELS, slashSuggestionsFor, type SlashSuggestion } from "../chat/slash-commands";
import { useSlashCommands } from "./use-slash-commands";
import { collectPromptHistory, stepComposerHistory, type ComposerDraftSnapshot } from "../chat/input-history";
import {
  clearEditorContentsNative,
  findAdjacentQuoteForDeletion,
  insertMentionAtRange,
  insertPlainTextAtRange,
  isCaretOnVisualEdgeLine,
  isHistoryInputType,
  isUndoRedoShortcut,
  normalizePastedText,
  parseDomToSegments,
  stripOrphanMentions,
} from "./composer-editor";
import {
  findMentionSegmentIndexForElement,
  insertMentionAtSegmentCursor,
  moveMentionToSegmentCursor,
  moveQuoteToSegmentCursor,
  resolveInlineDropTarget,
  startComposerPointerDrag,
  type DropIndicator,
  type ResolvedDropTarget,
} from "./composer-drag";
import {
  attachmentDisplayLabel,
  inlineQuotePreview,
  matchComposerTrigger,
  matchesAttachmentQuery,
  normalizeAfterEditorInput,
  reconcileEditingQueueIndex,
  removeQuoteSegment,
  resolveComposerPermissionMode,
  resolveComposerSubmitMode,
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
import { EFFORT_LABELS, UnifiedModelEffortPill } from "./ModelEffortPill";
import { extractClipboardImageFiles, isImageFile, readImageAttachment } from "./image-files";
import { UserImageLightbox } from "./MessageList";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconArrowRight,
  IconAt,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  HarnessIcon,
  IconImage,
  IconPaperclip,
  IconPencil,
  IconPlus,
  IconPuzzle,
  IconQuote,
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

const ACP_PERMISSION_MODES: Record<string, UiMode> = {
  default: "default",
  "accept-edits": "acceptEdits",
  acceptEdits: "acceptEdits",
  ask: "default", review: "auto", full: "bypass", custom: "plan",
  auto: "auto",
  plan: "plan",
  bypass: "bypass",
  "bypass-permissions": "bypass",
};

interface ActiveTrigger {
  kind: "at" | "slash";
  query: string;
  textNode: Text;
  startOffset: number;
  endOffset: number;
}

type AtSuggestion =
  | { kind: "attachment"; key: string; attachment: AttachmentItem }
  | { kind: "projectFile"; key: string; relPath: string };

type HoveredChip =
  | { variant: "mention"; text: string; kind: AttachmentKind; left: number; top: number }
  | { variant: "quote"; quoteId: string; text: string; left: number; top: number };

interface ComposerDragState {
  kind: "tray-attachment" | "editor-mention" | "editor-quote";
  label: string;
  attachmentKind?: AttachmentKind;
  thumbSrc?: string;
  pointerX: number;
  pointerY: number;
  indicator: DropIndicator | null;
}

function makeLocalId(prefix = "att"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function inferAttachmentKind(name: string, mime?: string): AttachmentKind {
  if (mime?.startsWith("image/")) return "image";
  if (mime?.startsWith("video/")) return "video";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return "image";
  if (["mp4", "mov", "webm", "mkv", "avi", "m4v"].includes(ext)) return "video";
  if (
    [
      "rs",
      "ts",
      "tsx",
      "js",
      "jsx",
      "mjs",
      "cjs",
      "py",
      "go",
      "java",
      "c",
      "cpp",
      "h",
      "hpp",
      "css",
      "scss",
      "html",
      "json",
      "toml",
      "yaml",
      "yml",
      "sh",
      "zsh",
      "sql",
    ].includes(ext)
  ) {
    return "code";
  }
  if (["md", "mdx", "txt", "pdf", "doc", "docx", "csv", "log"].includes(ext)) return "doc";
  return "file";
}

function formatFileSize(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function segmentsKey(segments: DraftSegment[]): string {
  return JSON.stringify(
    segments.map((segment) =>
      segment.type === "text"
        ? ["t", segment.text]
        : segment.type === "quote"
          ? ["q", segment.id, segment.text]
          : ["m", segment.attachmentId, segment.label, segment.path ?? "", segment.kind],
    ),
  );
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

function quoteIconSvg(): string {
  return '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M10 7H6a3 3 0 0 0-3 3v3a2 2 0 0 0 2 2h3v1a2 2 0 0 1-2 2H5a1 1 0 1 0 0 2h1a4 4 0 0 0 4-4V7Zm11 0h-4a3 3 0 0 0-3 3v3a2 2 0 0 0 2 2h3v1a2 2 0 0 1-2 2h-1a1 1 0 1 0 0 2h1a4 4 0 0 0 4-4V7Z"/></svg>';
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
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.className = "quote-chip align-baseline";
  chip.dataset.quoteId = quote.id;
  chip.dataset.quoteText = quote.text;

  const iconWrap = document.createElement("span");
  iconWrap.className = "inline-flex shrink-0 items-center opacity-85";
  iconWrap.innerHTML = quoteIconSvg();
  chip.appendChild(iconWrap);

  const textSpan = document.createElement("span");
  textSpan.className = "quote-chip-text";
  textSpan.textContent = inlineQuotePreview(quote.text);
  chip.appendChild(textSpan);

  return chip;
}

function renderSegmentsToDom(editor: HTMLElement, segments: DraftSegment[]): void {
  editor.innerHTML = "";
  if (segments.length === 0) return;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "text") {
      if (seg.text) {
        editor.appendChild(document.createTextNode(seg.text));
      }
      if (i === segments.length - 1 && seg.text.endsWith("\n")) {
        editor.appendChild(document.createElement("br"));
      }
    } else if (seg.type === "quote") {
      editor.appendChild(createQuoteChipElement(seg));
    } else {
      editor.appendChild(createMentionChipElement(seg));
    }
  }
}

function hasContentBeforeNode(root: HTMLElement, target: Node): boolean {
  let foundTarget = false;
  const walk = (container: Node): boolean => {
    for (const child of Array.from(container.childNodes)) {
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
  if (!textNode) return null;

  const before = (textNode.textContent ?? "").slice(0, offset);
  const matched = matchComposerTrigger(before, {
    allowSlash: !hasContentBeforeNode(editor, textNode),
  });
  if (!matched) return null;

  return {
    ...matched,
    textNode,
  };
}

function KindIcon({ kind, size = 14 }: { kind: AttachmentKind; size?: number }) {
  if (kind === "image") return <IconImage size={size} />;
  if (kind === "video") return <IconVideo size={size} />;
  return <IconFile size={size} />;
}

function QueuedPromptsDock({
  tabId,
  running,
  canLaunch,
  queuedPrompts,
  queuedImages,
  injectedPrompts,
  injectedImages,
  onSteerNow,
  onUpdate,
  onRemove,
}: {
  tabId: string;
  running: boolean;
  canLaunch: boolean;
  queuedPrompts: string[];
  queuedImages?: UserImage[][];
  injectedPrompts: string[];
  injectedImages?: UserImage[][];
  onSteerNow: (index: number) => void;
  onUpdate: (index: number, text: string, images?: UserImage[]) => void;
  onRemove: (index: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [editing, setEditing] = useState<(EditingQueueTarget & { images: UserImage[] }) | null>(null);
  const [editText, setEditText] = useState("");
  const [preview, setPreview] = useState<{ images: UserImage[]; index: number } | null>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editIme = useImeGuard();

  const resizeEditArea = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, []);

  useEffect(() => {
    setCollapsed(false);
    setEditing(null);
    setEditText("");
  }, [tabId]);

  useEffect(() => {
    if (queuedPrompts.length === 0) {
      setCollapsed(false);
    }
    setEditing((prev) => {
      const next = reconcileEditingQueueIndex(prev, queuedPrompts);
      if (prev && !next) setEditText("");
      return next && prev ? { ...next, images: prev.images } : null;
    });
  }, [queuedPrompts]);

  useEffect(() => {
    if (editing === null) return;
    const el = editRef.current;
    if (!el) return;
    el.focus();
    resizeEditArea(el);
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editing?.index, resizeEditArea]);

  const startEdit = (index: number, prompt: string, images: UserImage[]) => {
    setCollapsed(false);
    setEditing({ index, original: prompt, images });
    setEditText(prompt);
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditText("");
  };

  const commitEdit = () => {
    if (editing === null) return;
    onUpdate(editing.index, editText, editing.images);
    setEditing(null);
    setEditText("");
  };

  const handleRemove = (index: number) => {
    if (editing !== null) {
      if (editing.index === index) {
        setEditing(null);
        setEditText("");
      } else if (index < editing.index) {
        setEditing({ ...editing, index: editing.index - 1 });
      }
    }
    onRemove(index);
  };

  if (queuedPrompts.length === 0 && injectedPrompts.length === 0) return null;

  const helperText = running ? msg("当前回复完成后自动发送") : msg("点击 → 立即发送");

  return (
    <div className="overflow-hidden rounded-[16px] border border-line bg-surface-2">
      {injectedPrompts.length > 0 && (
        <div
          className={`flex flex-col divide-y divide-line/40 ${
            queuedPrompts.length > 0 ? "border-b border-line/60 bg-surface/60" : ""
          }`}
        >
          {injectedPrompts.map((prompt, idx) => {
            const imgs = injectedImages?.[idx] ?? [];
            const summary = imgs.length > 0
              ? (prompt ? msg("[{count} 张图片] {prompt}", { count: imgs.length, prompt }) : msg("[{count} 张图片]", { count: imgs.length }))
              : prompt;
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
        <>
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            title={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            className={`group flex w-full items-center justify-between gap-2 px-3.5 text-left transition-colors ${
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
            <div className="max-h-[180px] divide-y divide-line/50 overflow-y-auto pb-2">
              {queuedPrompts.map((prompt, index) => {
                const isEditing = editing?.index === index;
                const imgs = isEditing ? editing.images : (queuedImages?.[index] ?? []);
                return (
                  <div
                    key={`${index}-${prompt.slice(0, 24)}`}
                    className="space-y-1.5 px-3.5 py-1.5"
                  >
                    <div className="flex items-start gap-3">
                      {isEditing ? (
                        <>
                          <textarea
                            ref={editRef}
                            rows={1}
                            value={editText}
                            onChange={(e) => {
                              setEditText(e.target.value);
                              resizeEditArea(e.target);
                            }}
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
                            title={prompt || (imgs.length > 0 ? msg("[{count} 张图片]", { count: imgs.length }) : "")}
                          >
                            {prompt || (imgs.length > 0 ? msg("[{count} 张图片]", { count: imgs.length }) : "")}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={!canLaunch}
                              onClick={() => onSteerNow(index)}
                              title={running ? msg("立即发送到当前会话（将在工具边界或本轮结束后生效）") : msg("立即发送")}
                              aria-label={running ? msg("立即注入当前会话") : msg("立即发送")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconArrowRight size={14.5} />
                            </button>
                            <button
                              type="button"
                              onClick={() => startEdit(index, prompt, imgs)}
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
                    {imgs.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {imgs.map((image, imgIdx) => (
                          <div key={image.id} className="relative">
                            <img
                              src={`data:${image.mediaType};base64,${image.data}`}
                              alt={msg("图片 {index}", { index: imgIdx + 1 })}
                              title={msg("双击查看大图")}
                              onDoubleClick={() => setPreview({ images: imgs, index: imgIdx })}
                              className="h-10 w-10 cursor-zoom-in rounded-md border border-line bg-canvas object-cover transition-opacity hover:opacity-90"
                            />
                            {isEditing && (
                              <button
                                type="button"
                                aria-label={msg("移除图片")}
                                title={msg("移除图片")}
                                onClick={() =>
                                  setEditing((prev) =>
                                    prev ? { ...prev, images: prev.images.filter((item) => item.id !== image.id) } : prev,
                                  )
                                }
                                className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm hover:bg-hover hover:text-ink"
                              >
                                <IconX size={9} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      {preview && (
        <UserImageLightbox
          images={preview.images}
          index={preview.index}
          onChangeIndex={(index) => setPreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

function AcpOptionPill({
  option,
  value,
  onChange,
  includeTurbo = false,
  disabled = false,
  busy = false,
  title,
}: {
  option: AcpConfigOption;
  value: string;
  onChange: (value: string) => void;
  includeTurbo?: boolean;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
}) {
  const category = option.category ?? option.id;
  const isModeOption = category === "mode";
  const rawItems =
    isModeOption &&
    includeTurbo &&
    !option.options.some((item) => item.value === ACP_TURBO_MODE)
      ? [...option.options, { value: ACP_TURBO_MODE, name: msg("全放行") }]
      : option.options;
  const options: PillOption[] = rawItems.map((item) => {
    const itemMode =
      isModeOption && Object.hasOwn(ACP_PERMISSION_MODES, item.value)
        ? ACP_PERMISSION_MODES[item.value]
        : undefined;
    const description = acpOptionValueDescription(option, item.value);
    return {
      value: item.value,
      label: acpOptionValueLabel(option, item.value),
      ...(description ? { description } : {}),
      ...(itemMode ? { icon: <PermissionModeIcon mode={itemMode} size={16} /> } : {}),
      ...(itemMode === "bypass" ? { warn: true } : {}),
    };
  });
  const mode = isModeOption && Object.hasOwn(ACP_PERMISSION_MODES, value)
    ? ACP_PERMISSION_MODES[value]
    : undefined;
  const label =
    options.find((item) => item.value === value)?.label ??
    acpOptionValueLabel(option, value);
  return (
    <PillMenu
      icon={
        busy ? (
          <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
        ) : mode ? (
          <PermissionModeIcon mode={mode} size={14} />
        ) : undefined
      }
      label={label}
      value={value}
      options={options}
      warn={mode === "bypass"}
      disabled={disabled || busy}
      title={title}
      triggerClassName={
        mode
          ? `${PILL_TRIGGER_CLASS} min-w-0 max-w-[120px] whitespace-nowrap transition-colors hover:bg-hover ${permissionModeTone(mode)}`
          : undefined
      }
      onChange={onChange}
    />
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

  const ime = useImeGuard();
  const isComposingRef = ime.isComposingRef;
  const savedRangeRef = useRef<Range | null>(null);
  const dismissedTriggerRef = useRef(false);
  const lastSyncedKeyRef = useRef<string>("");
  const lastSegmentsRef = useRef<DraftSegment[]>(tab.segments);
  const syncedEditorRef = useRef<HTMLDivElement | null>(null);
  const hasEditedInEpochRef = useRef(false);
  const editorFocusedRef = useRef(false);
  const focusAfterMountRef = useRef(false);
  const lastFocusSeqRef = useRef<{ tabId: string; seq: number }>({
    tabId: tab.id,
    seq: tab.composerFocusSeq ?? 0,
  });
  const dragDepthRef = useRef(0);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composerDragCleanupRef = useRef<(() => void) | null>(null);
  const composerDragActiveRef = useRef(false);
  const pendingCaretAfterSegmentRef = useRef<number | null>(null);

  const [editorEpoch, setEditorEpoch] = useState(0);
  const [showPlaceholder, setShowPlaceholder] = useState(tab.segments.length === 0);
  const [localDragOver, setLocalDragOver] = useState(false);
  const [trigger, setTrigger] = useState<ActiveTrigger | null>(null);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const [plusOpen, setPlusOpen] = useState(false);
  const [plusView, setPlusView] = useState<"root" | "skills" | "plugins">("root");
  const [skillQuery, setSkillQuery] = useState("");
  const [modelOpen, setModelOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);

  const [hoveredChip, setHoveredChip] = useState<HoveredChip | null>(null);
  const [copiedChip, setCopiedChip] = useState(false);
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const [composerDrag, setComposerDrag] = useState<ComposerDragState | null>(null);

  const previewableImages = useMemo(
    () =>
      tab.attachments.filter(
        (att): att is AttachmentItem & { data: string; mediaType: string } =>
          att.kind === "image" && Boolean(att.data && att.mediaType),
      ),
    [tab.attachments],
  );
  const previewIndex = previewImageId
    ? previewableImages.findIndex((att) => att.id === previewImageId)
    : -1;
  const previewImage = previewIndex >= 0 ? previewableImages[previewIndex] : null;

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
  const allowSide = hasCapability(tab.harness, "chat.side");
  const allowFiles = hasCapability(tab.harness, "chat.files");
  const allowUploads = allowFiles || !rejectsImages(tab);
  const allowCompact = supportsCompact(tab.harness, tab.chat.acp?.commands);
  const acpCatalogEntry = harnessCatalog[tab.harness];
  const effectiveAcp = useMemo(
    () =>
      acpTab
        ? resolveEffectiveAcpOptions({
            harness: tab.harness,
            live: tab.live,
            liveOptions: tab.chat.acp?.configOptions,
            catalogConfigOptions: acpCatalogEntry?.configOptions,
            modelCapabilities: acpCatalogEntry?.modelCapabilities,
            defaults: acpDefaults[tab.harness],
          })
        : { options: [], liveHasModel: false, liveHasThought: false },
    [
      acpTab,
      tab.harness,
      tab.live,
      tab.chat.acp?.configOptions,
      acpCatalogEntry?.configOptions,
      acpCatalogEntry?.modelCapabilities,
      acpDefaults,
      lang,
    ],
  );
  const acpOptions = effectiveAcp.options;
  const selectOptions = acpOptions.filter(option => (!option.type || option.type === "select") &&
    ((option.category ?? option.id) !== "model" || hasCapability(tab.harness, "model.switch")));
  const modeOption = tab.harness === "codex" && !tab.live ? codexMode : findAcpConfigOption(selectOptions, "mode");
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
  const isDragging = draggingOver || localDragOver;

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
    setPreviewImageId(null);
  }, [tab.id]);

  useEffect(() => {
    if (previewImageId && previewIndex === -1) {
      setPreviewImageId(null);
    }
  }, [previewImageId, previewIndex]);

  useEffect(() => {
    if (!previewImage) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPreviewImageId(null);
      } else if (event.key === "ArrowLeft" && previewableImages.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const prevIdx = (previewIndex - 1 + previewableImages.length) % previewableImages.length;
        setPreviewImageId(previewableImages[prevIdx].id);
      } else if (event.key === "ArrowRight" && previewableImages.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const nextIdx = (previewIndex + 1) % previewableImages.length;
        setPreviewImageId(previewableImages[nextIdx].id);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [previewImage, previewIndex, previewableImages]);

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
        (seg.type === "mention" || seg.type === "quote") &&
        nextSeg?.type === "text" &&
        nextSeg.text.startsWith(" ") &&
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

  // Guard against stale native undo/redo across tab switches, sends, history steps, or recalls.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const handleBeforeInput = (event: InputEvent) => {
      if (isHistoryInputType(event.inputType) && !hasEditedInEpochRef.current) {
        event.preventDefault();
      }
    };
    editor.addEventListener("beforeinput", handleBeforeInput);
    return () => {
      editor.removeEventListener("beforeinput", handleBeforeInput);
    };
  }, [tab.id, editorEpoch]);

  // Mount fresh editor hosts on external segment replacements (tab switch, send, history, recall, removeAttachment)
  // so native browser undo/redo never leaks across boundaries.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const isFreshMount = editor !== syncedEditorRef.current;
    if (!isFreshMount && isComposingRef.current) return;

    const focusSeq = tab.composerFocusSeq ?? 0;
    let focusRequested = false;
    if (lastFocusSeqRef.current.tabId !== tab.id) {
      lastFocusSeqRef.current = { tabId: tab.id, seq: focusSeq };
    } else if (lastFocusSeqRef.current.seq !== focusSeq) {
      lastFocusSeqRef.current.seq = focusSeq;
      focusRequested = true;
      focusAfterMountRef.current = true;
    }

    const key = `${tab.id}\0${segmentsKey(tab.segments)}`;
    if (isFreshMount) {
      isComposingRef.current = false;
      syncedEditorRef.current = editor;
      hasEditedInEpochRef.current = false;
      renderSegmentsToDom(editor, tab.segments);
      lastSegmentsRef.current = tab.segments;
      lastSyncedKeyRef.current = key;
      setShowPlaceholder(tab.segments.length === 0);
      const shouldFocus = visible && (focusAfterMountRef.current || editorFocusedRef.current);
      const pendingCaretIdx = pendingCaretAfterSegmentRef.current;
      pendingCaretAfterSegmentRef.current = null;
      focusAfterMountRef.current = false;
      if (shouldFocus) {
        editor.focus();
        if (pendingCaretIdx !== null && pendingCaretIdx >= 0 && pendingCaretIdx < tab.segments.length) {
          placeCaretAfterSegmentIndex(editor, tab.segments, pendingCaretIdx);
        } else {
          placeCaretAtEnd(editor);
        }
      } else {
        savedRangeRef.current = null;
      }
      setTrigger(null);
      setHoveredChip(null);
      return;
    }

    if (tab.segments !== lastSegmentsRef.current || key !== lastSyncedKeyRef.current) {
      focusAfterMountRef.current = focusAfterMountRef.current || document.activeElement === editor;
      lastSegmentsRef.current = tab.segments;
      lastSyncedKeyRef.current = "";
      setEditorEpoch((n) => n + 1);
      return;
    }

    if (focusRequested && visible) {
      focusAfterMountRef.current = false;
      editor.focus();
      placeCaretAtEnd(editor);
    }
  }, [tab.id, tab.segments, tab.composerFocusSeq, editorEpoch, visible, isComposingRef, placeCaretAtEnd, placeCaretAfterSegmentIndex]);

  // Close plus popover on outside click / Escape
  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!plusRootRef.current?.contains(target)) {
        setPlusOpen(false);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        setPlusOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusOpen]);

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
  }, [tab.id]);

  const triggerKind = trigger?.kind ?? null;
  const triggerQuery = trigger?.kind === "at" ? trigger.query : "";

  // Fetch project files for @ autocomplete
  useEffect(() => {
    if (!allowFiles || triggerKind !== "at" || !tab.cwd) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      bridge
        .listProjectFiles(tab.cwd, triggerQuery)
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
  }, [triggerKind, triggerQuery, tab.cwd, allowFiles]);

  const atSuggestions = useMemo<AtSuggestion[]>(() => {
    if (!trigger || trigger.kind !== "at") return [];
    const matchedAttachments: AtSuggestion[] = tab.attachments
      .filter((att) => matchesAttachmentQuery(att, trigger.query))
      .map((attachment) => ({
        kind: "attachment",
        key: `att:${attachment.id}`,
        attachment,
      }));

    if (!allowFiles) return matchedAttachments;

    const cleanCwd =
      tab.cwd.endsWith("/") && tab.cwd.length > 1 ? tab.cwd.slice(0, -1) : tab.cwd;
    const attachedPaths = new Set(
      tab.attachments.map((att) => att.path).filter((p): p is string => Boolean(p)),
    );
    const matchedFiles: AtSuggestion[] = projectFiles
      .filter((relPath) => {
        const fullPath = cleanCwd ? `${cleanCwd}/${relPath}` : relPath;
        return !attachedPaths.has(fullPath);
      })
      .slice(0, 12)
      .map((relPath) => ({
        kind: "projectFile",
        key: `file:${relPath}`,
        relPath,
      }));

    return [...matchedAttachments, ...matchedFiles];
  }, [trigger, tab.attachments, tab.cwd, projectFiles, allowFiles, lang]);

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
    if (!trigger || activeSuggestionCount === 0) return;
    suggestionListRef.current
      ?.querySelector<HTMLElement>(`[data-suggestion-index="${selectedIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [trigger, selectedIndex, activeSuggestionCount]);

  const saveCaretPosition = useCallback(() => {
    const editor = editorRef.current;
    const sel = window.getSelection();
    if (!editor || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editor.contains(range.startContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  const syncDomToStore = useCallback((): boolean => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return false;
    const state = useApp.getState();
    const liveTab =
      state.tabs[tab.id] ?? (state.welcomeTab.id === tab.id ? state.welcomeTab : null);
    const validAttachmentIds = new Set((liveTab?.attachments ?? []).map((att) => att.id));

    const rawParsed = parseDomToSegments(editor);
    const orphanCheck = stripOrphanMentions(
      rawParsed,
      validAttachmentIds,
      lastSegmentsRef.current,
    );
    const parsed = normalizeAfterEditorInput(lastSegmentsRef.current, orphanCheck.segments);
    const isEffectivelyEmpty = parsed.length === 0;

    if (orphanCheck.stripped) {
      focusAfterMountRef.current = document.activeElement === editor;
      lastSegmentsRef.current = parsed;
      lastSyncedKeyRef.current = "";
      setShowPlaceholder(isEffectivelyEmpty);
      setDraftSegments(parsed);
      setEditorEpoch((n) => n + 1);
      return true;
    }

    if (isEffectivelyEmpty && rawParsed.length > 0) {
      clearEditorContentsNative(editor);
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

    const nextKey = `${tab.id}\0${segmentsKey(parsed)}`;
    const changed = nextKey !== lastSyncedKeyRef.current;
    setShowPlaceholder(isEffectivelyEmpty);
    if (!changed) {
      return false;
    }
    lastSegmentsRef.current = parsed;
    lastSyncedKeyRef.current = nextKey;
    setDraftSegments(parsed);
    return true;
  }, [tab.id, isComposingRef, setDraftSegments, placeCaretAtEnd]);

  const refreshTrigger = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    saveCaretPosition();
    const next = detectEditorTrigger(editor);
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
  }, [saveCaretPosition]);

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
      const result = insertMentionAtRange(editor, range, chip);
      hasEditedInEpochRef.current = true;
      if (!result.usedNative && result.fallbackSpace) {
        placeCaretAfterNode(result.fallbackSpace);
      } else {
        saveCaretPosition();
      }
      syncDomToStore();
      setTrigger(null);
    },
    [getInsertionRange, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const insertTextAtCaret = useCallback(
    (text: string) => {
      const editor = editorRef.current;
      if (!editor || !text) return;
      const range = getInsertionRange(editor);
      const result = insertPlainTextAtRange(editor, range, text);
      hasEditedInEpochRef.current = true;
      if (!result.usedNative && result.fallbackNode) {
        placeCaretAfterNode(result.fallbackNode);
      } else {
        saveCaretPosition();
      }
      syncDomToStore();
      setTrigger(null);
    },
    [getInsertionRange, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const replaceTriggerWithMention = useCallback(
    (active: ActiveTrigger, attachment: AttachmentItem) => {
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
      const result = insertMentionAtRange(editor, range, chip);
      hasEditedInEpochRef.current = true;
      if (!result.usedNative && result.fallbackSpace) {
        placeCaretAfterNode(result.fallbackSpace);
      } else {
        saveCaretPosition();
      }
      syncDomToStore();
      setTrigger(null);
    },
    [insertMentionAtCaret, isComposingRef, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const replaceTriggerWithCommand = useCallback(
    (active: ActiveTrigger, commandName: string) => {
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
      const result = insertPlainTextAtRange(editor, range, inserted);
      hasEditedInEpochRef.current = true;
      if (!result.usedNative && result.fallbackNode) {
        placeCaretAfterNode(result.fallbackNode);
      } else {
        saveCaretPosition();
      }
      syncDomToStore();
      setTrigger(null);
    },
    [insertTextAtCaret, isComposingRef, placeCaretAfterNode, saveCaretPosition, syncDomToStore],
  );

  const chooseAtSuggestion = useCallback(
    (item: AtSuggestion) => {
      if (!trigger || trigger.kind !== "at") return;
      if (item.kind === "attachment") {
        replaceTriggerWithMention(trigger, item.attachment);
        return;
      }
      const cleanCwd =
        tab.cwd.endsWith("/") && tab.cwd.length > 1 ? tab.cwd.slice(0, -1) : tab.cwd;
      const fullPath = cleanCwd ? `${cleanCwd}/${item.relPath}` : item.relPath;
      const currentAttachments = () => {
        const state = useApp.getState();
        return (
          state.tabs[tab.id]?.attachments ??
          (state.welcomeTab.id === tab.id ? state.welcomeTab.attachments : [])
        );
      };
      const existing = currentAttachments().find((att) => att.path === fullPath);
      if (existing) {
        replaceTriggerWithMention(trigger, existing);
        if (existing.kind === "image" && !existing.data && existing.path) {
          void hydrateAttachment(tab.id, existing.id, existing.path);
        }
        return;
      }
      const name = item.relPath.split("/").filter(Boolean).pop() ?? item.relPath;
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
      replaceTriggerWithMention(trigger, added);
      void hydrateAttachment(tab.id, added.id, fullPath);
    },
    [trigger, tab.cwd, tab.id, addAttachments, hydrateAttachment, replaceTriggerWithMention],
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

  const attachBrowserFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const withPaths: string[] = [];
      const browserOnly: File[] = [];
      for (const file of files) {
        const nativePath = (file as File & { path?: string }).path;
        if (nativePath) withPaths.push(nativePath);
        else browserOnly.push(file);
      }

      if (withPaths.length > 0) {
        await addFilePaths(withPaths);
      }

      if (browserOnly.length > 0) {
        const built: AttachmentItem[] = [];
        for (const file of browserOnly) {
          const kind = inferAttachmentKind(file.name, file.type);
          if (kind === "image" && isImageFile(file)) {
            try {
              built.push(await readImageAttachment(file));
              continue;
            } catch {
              // fall through to generic attachment
            }
          }
          built.push({
            id: makeLocalId("file"),
            kind,
            index: 1,
            name: file.name || msg("附件"),
            size: file.size,
            mediaType: file.type || undefined,
          });
        }
        if (built.length > 0) addAttachments(built);
      }
    },
    [addAttachments, addFilePaths],
  );

  const handlePickFiles = useCallback(async () => {
    setPlusOpen(false);
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await addFilePaths(paths);
        return;
      }
    } catch {
      // fall through in browser preview
    }
    if (!("__TAURI_INTERNALS__" in window)) {
      fileInputRef.current?.click();
    }
  }, [addFilePaths]);

  const isBtwDraft = /^\/btw(?:\s|$)/.test(tab.draft.trim());
  const imagesUnsupported = rejectsImages(tab) && tab.images.length > 0;
  const submitMode = imagesUnsupported ? "images_unsupported" : resolveComposerSubmitMode({
    running,
    blocked,
    canLaunch,
    hasDraft: tab.draft.trim().length > 0,
    hasAttachments: tab.attachments.length > 0,
    hasImages: tab.images.length > 0,
    isBtw: isBtwDraft,
  });

  const handleSubmit = useCallback(() => {
    if (submitMode === "images_unsupported") {
      showToast(msg("此运行环境不支持图片"), "warn");
      return;
    }
    if (submitMode === "disabled") return;
    void send();
  }, [submitMode, send, showToast]);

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
      const editor = editorRef.current;
      const current = editor ? parseDomToSegments(editor) : lastSegmentsRef.current;
      const next = removeQuoteSegment(current, quoteId);
      if (next === current) return;
      focusAfterMountRef.current = true;
      hasEditedInEpochRef.current = true;
      setHoveredChip(null);
      setDraftSegments(next);
    },
    [setDraftSegments],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (ime.isImeEvent(event)) return;

    if (!hasEditedInEpochRef.current && isUndoRedoShortcut(event)) {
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
        const targetQuoteId = findAdjacentQuoteForDeletion(
          editor,
          event.key === "Backspace" ? "backward" : "forward",
        );
        if (targetQuoteId) {
          event.preventDefault();
          removeQuoteFromDraft(targetQuoteId);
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
        dismissedTriggerRef.current = true;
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
      !tab.draft.trim() &&
      tab.attachments.length === 0
    ) {
      event.preventDefault();
      insertTextAtCaret(tab.chat.promptSuggestion);
      return;
    }

    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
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
      const direction = event.key === "ArrowUp" ? "up" : "down";
      const onEdgeLine =
        !editor || isCaretOnVisualEdgeLine(editor, direction === "up" ? "first" : "last");

      if (onEdgeLine && (direction === "up" || liveHistory !== null)) {
        const next = stepComposerHistory(
          promptHistory,
          liveHistory,
          currentSnapshot,
          direction,
        );
        if (next) {
          event.preventDefault();
          focusAfterMountRef.current = true;
          lastSyncedKeyRef.current = "";
          applyComposerHistory(tab.id, next.draft, next.history);
          setEditorEpoch((n) => n + 1);
          setTrigger(null);
          return;
        }
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length > 0) {
      event.preventDefault();
      void attachBrowserFiles(imageFiles);
      return;
    }

    event.preventDefault();
    const plain = normalizePastedText(event.clipboardData.getData("text/plain"));
    if (plain) {
      insertTextAtCaret(plain);
    }
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setLocalDragOver(true);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    if (!localDragOver) setLocalDragOver(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setLocalDragOver(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setLocalDragOver(false);
    if (event.dataTransfer?.files?.length) {
      void attachBrowserFiles(event.dataTransfer.files);
    }
  };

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
        const currentSegments = parseDomToSegments(editor);
        const result = insertMentionAtSegmentCursor(currentSegments, drop.cursor, {
          type: "mention",
          attachmentId: att.id,
          label,
          ...(att.path ? { path: att.path } : {}),
          kind: att.kind,
        });
        pendingCaretAfterSegmentRef.current = result.insertedSegmentIndex;
        focusAfterMountRef.current = true;
        hasEditedInEpochRef.current = true;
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
          const currentSegments = parseDomToSegments(editor);
          const moved = moveMentionToSegmentCursor(currentSegments, sourceSegmentIndex, drop.cursor);
          if (!moved) {
            editor.focus();
            placeCaretAfterNode(mentionChip);
            return;
          }
          pendingCaretAfterSegmentRef.current = moved.insertedSegmentIndex;
          focusAfterMountRef.current = true;
          hasEditedInEpochRef.current = true;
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
            label: inlineQuotePreview(quoteText),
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
          const currentSegments = parseDomToSegments(editor);
          const moved = moveQuoteToSegmentCursor(currentSegments, quoteId, drop.cursor);
          if (!moved) {
            editor.focus();
            placeCaretAfterNode(quoteChip);
            return;
          }
          pendingCaretAfterSegmentRef.current = moved.insertedSegmentIndex;
          focusAfterMountRef.current = true;
          hasEditedInEpochRef.current = true;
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
      const quoteRect = quote.getBoundingClientRect();
      const wrapRect = editorWrapRef.current.getBoundingClientRect();
      const centerLeft = quoteRect.left - wrapRect.left + quoteRect.width / 2;
      const clampedLeft = Math.max(120, Math.min(wrapRect.width - 120, centerLeft));
      const top = quoteRect.top - wrapRect.top - 6;
      const quoteId = quote.dataset.quoteId || "";
      const text = quote.dataset.quoteText || "";
      if (text) {
        setHoveredChip({ variant: "quote", quoteId, text, left: clampedLeft, top });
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
    const fromEl = (event.target as HTMLElement | null)?.closest(".mention-chip, .quote-chip");
    if (!fromEl) return;
    const toEl = event.relatedTarget as HTMLElement | null;
    if (toEl && fromEl.contains(toEl)) return;
    scheduleHoverClose();
  };

  const copyHoveredChip = async () => {
    if (!hoveredChip) return;
    try {
      await navigator.clipboard.writeText(hoveredChip.text);
      setCopiedChip(true);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = setTimeout(() => setCopiedChip(false), 1500);
    } catch {
      // ignore clipboard errors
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
    ? effectiveAcp.liveHasModel
      ? acpModelOption.currentValue
      : (tab.acpConfig[acpModelOption.id] ?? acpModelOption.currentValue)
    : undefined;
  const acpModelChoice = acpModelOption?.options.find((item) => item.value === acpModelValue);
  const acpThoughtChoices = useMemo(
    () =>
      resolveAcpThoughtChoices({
        modelValue: acpModelValue,
        modelName: acpModelChoice?.name,
        rawThoughtOption: acpThoughtOption,
        modelCapabilities: acpCatalogEntry?.modelCapabilities,
        thoughtLevelsByModel: acpCatalogEntry?.thoughtLevelsByModel,
      }),
    [
      acpModelValue,
      acpModelChoice?.name,
      acpThoughtOption,
      acpCatalogEntry?.modelCapabilities,
      acpCatalogEntry?.thoughtLevelsByModel,
      lang,
    ],
  );
  const rawAcpThoughtValue = acpThoughtOption
    ? effectiveAcp.liveHasThought
      ? acpThoughtOption.currentValue
      : (tab.acpConfig[acpThoughtOption.id] ?? acpThoughtOption.currentValue)
    : undefined;
  const acpThoughtValue = clampThoughtLevel(
    rawAcpThoughtValue,
    acpThoughtChoices.map((item) => item.value),
    acpThoughtOption?.currentValue,
  );
  const acpThoughtDefault = acpThoughtChoices.find(
    (item) => item.value === "" || item.value === "default",
  );

  const placeholderText = !canLaunch
    ? lockReason
    : running
      ? msg("输入后续消息，按 Enter 加入排队…")
      : msg("输入消息，@ 引用文件或附件，/ 使用命令，Shift+Enter 换行");

  return (
    <div
      className="relative flex flex-col gap-2"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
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
        running={running}
        canLaunch={canLaunch}
        queuedPrompts={tab.queuedPrompts}
        queuedImages={tab.task?.queuedImages}
        injectedPrompts={tab.injectedPrompts}
        injectedImages={tab.injectedImages}
        onSteerNow={(index) => void sendQueuedNow(index, tab.id)}
        onUpdate={(index, text, images) => updateQueuedPrompt(index, text, tab.id, images)}
        onRemove={(index) => removeQueuedPrompt(index, tab.id)}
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

      {/* @ / Autocomplete Popup */}
      {trigger && activeSuggestionCount > 0 && (
        <div
          ref={suggestionListRef}
          role="listbox"
          aria-label={trigger.kind === "at" ? msg("选择文件或附件") : msg("选择命令或技能")}
          className="popover-panel absolute bottom-full left-0 z-30 mb-2 max-h-[280px] w-full max-w-[460px] overflow-y-auto p-1.5"
        >
          {trigger.kind === "at" ? (
            <>
              {atSuggestions.some((s) => s.kind === "attachment") && (
                <div className="px-2.5 pb-1 pt-0.5 text-ui-xs font-medium text-muted">
                  {msg("当前附件")}
                </div>
              )}
              {atSuggestions.map((item, index) => {
                const isFirstProjectFile =
                  item.kind === "projectFile" &&
                  (index === 0 || atSuggestions[index - 1]?.kind !== "projectFile");
                const active = index === selectedIndex;
                if (item.kind === "attachment") {
                  const att = item.attachment;
                  const displayLabel = attachmentDisplayLabel(att);
                  const hasThumb = att.kind === "image" && Boolean(att.data && att.mediaType);
                  const secondary =
                    att.kind === "image"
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
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-suggestion-index={index}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseMove={() => setSelectedIndex(index)}
                        onClick={() => chooseAtSuggestion(item)}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                          active ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60"
                        }`}
                      >
                        {hasThumb ? (
                          <img
                            src={`data:${att.mediaType};base64,${att.data}`}
                            alt={displayLabel}
                            draggable={false}
                            className="h-7 w-7 shrink-0 rounded-md border border-line bg-surface object-cover"
                          />
                        ) : att.kind === "image" || att.kind === "video" ? (
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-muted">
                            <KindIcon kind={att.kind} size={13} />
                          </span>
                        ) : (
                          <FileTypeBadge fileName={att.name} />
                        )}
                        <span className="min-w-0 flex-1 truncate font-mono text-ui-sm">
                          {displayLabel}
                        </span>
                        {secondary && (
                          <span
                            className="max-w-[180px] truncate text-ui-xs text-subtle"
                            title={att.path ?? secondary}
                          >
                            {secondary}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                }
                const slashIdx = item.relPath.lastIndexOf("/");
                const fileName = slashIdx >= 0 ? item.relPath.slice(slashIdx + 1) : item.relPath;
                const dirName = slashIdx >= 0 ? item.relPath.slice(0, slashIdx) : "";
                return (
                  <div key={item.key}>
                    {isFirstProjectFile && (
                      <div className="mt-1 px-2.5 pb-1 pt-0.5 text-ui-xs font-medium text-muted">
                        {msg("项目文件")}
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-suggestion-index={index}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={() => setSelectedIndex(index)}
                      onClick={() => chooseAtSuggestion(item)}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                        active ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60"
                      }`}
                    >
                      <FileTypeBadge fileName={fileName} />
                      <span className="shrink-0 font-mono text-ui-sm font-medium">{fileName}</span>
                      {dirName && (
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-ui-xs text-subtle"
                          title={item.relPath}
                        >
                          {dirName}
                        </span>
                      )}
                    </button>
                  </div>
                );
              })}
            </>
          ) : (
            <>
              <div className="px-2.5 pb-1 pt-0.5 text-ui-xs font-medium text-muted">
                {msg("命令与技能")}
              </div>
              {slashSuggestions.map((item, index) => {
                const active = index === selectedIndex;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-suggestion-index={index}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => setSelectedIndex(index)}
                    onClick={() => chooseSlashSuggestion(item)}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-ui-sm font-medium text-ink">
                          /{item.name}
                        </span>
                        <span className="rounded bg-surface px-1.5 py-0.2 text-ui-xs text-muted">
                          {item.badge}
                        </span>
                      </div>
                      {item.description && (
                        <div className="truncate text-ui-xs text-muted">{item.description}</div>
                      )}
                    </div>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}

      {/* Main Kimi Code Composer Card */}
      <div
        className={`composer-card relative isolate rounded-[20px] px-4 pb-2 pt-3.5 ${
          isDragging
            ? "!border-dashed !border-blue bg-blue-soft/30 shadow-[0_0_0_3px_var(--blue-soft)]"
            : ""
        }`}
      >
        {visible && <ComposerWeather quiet={tab.chat.items.length > 0 || !canLaunch || running} cover={mascotCover} />}
        {visible && <ComposerMascot tab={tab} running={running} cover={mascotCover} />}
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[20px] bg-blue-soft/30 backdrop-blur-[1px]">
            <div className="rounded-full border border-blue/40 bg-surface-elevated px-4 py-1.5 text-[13px] font-medium text-blue shadow-sm">
              {msg("松开以上传文件或图片")}
            </div>
          </div>
        )}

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
                              setPreviewImageId(att.id);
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
                      className={`relative h-16 w-16 select-none overflow-hidden rounded-[12px] border border-line bg-surface ${
                        canPreviewImage ? "cursor-grab active:cursor-grabbing" : "cursor-grab active:cursor-grabbing"
                      }`}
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
                    <div
                      title={att.name}
                      className="relative flex h-16 w-16 cursor-grab select-none items-center justify-center overflow-hidden rounded-[12px] border border-line bg-zinc-900 text-white active:cursor-grabbing"
                    >
                      <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                        aria-hidden="true"
                        className="opacity-90"
                      >
                        <path d="M8 5.14v14l11-7-11-7z" />
                      </svg>
                      <span className="absolute bottom-1 right-1 rounded-full bg-black/75 px-1.5 font-mono text-[10px] leading-[15px] text-white">
                        {att.index}
                      </span>
                    </div>
                  ) : (
                    <div
                      title={att.path ?? att.name}
                      className="flex h-10 max-w-[230px] cursor-grab select-none items-center gap-2 rounded-[10px] border border-line bg-surface px-2.5 active:cursor-grabbing"
                    >
                      <IconFile size={15} className="shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-ui-sm font-medium leading-tight text-ink">
                          {att.name}
                        </div>
                        {sizeText && (
                          <div className="text-code-sm leading-tight text-muted">
                            {sizeText}
                          </div>
                        )}
                      </div>
                      <span className="shrink-0 rounded-full border border-line bg-surface-elevated px-1.5 py-0.2 font-mono text-[10px] text-muted">
                        {att.index}
                      </span>
                    </div>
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
                      onClick={() => removeAttachment(att.id)}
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
            <div
              onMouseEnter={() => {
                if (hoverCloseTimerRef.current) {
                  clearTimeout(hoverCloseTimerRef.current);
                  hoverCloseTimerRef.current = null;
                }
              }}
              onMouseLeave={scheduleHoverClose}
              style={{ left: `${hoveredChip.left}px`, top: `${hoveredChip.top}px` }}
              className={`popover-panel absolute z-30 flex -translate-x-1/2 -translate-y-full gap-2 rounded-[10px] px-2.5 py-1.5 text-[12px] ${
                hoveredChip.variant === "quote"
                  ? "w-max max-w-[min(420px,calc(100%-16px))] items-start"
                  : "max-w-[340px] items-center"
              }`}
            >
              {hoveredChip.variant === "mention" ? (
                <>
                  <span className="shrink-0 text-muted">
                    <KindIcon kind={hoveredChip.kind} size={13} />
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-ink" title={hoveredChip.text}>
                    {hoveredChip.text}
                  </span>
                </>
              ) : (
                <>
                  <span className="mt-0.5 shrink-0 text-muted">
                    <IconQuote size={12.5} />
                  </span>
                  <span className="max-h-[180px] min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words leading-[1.5] text-ink">
                    {hoveredChip.text}
                  </span>
                </>
              )}
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  aria-label={hoveredChip.variant === "quote" ? msg("复制引用内容") : msg("复制路径")}
                  title={msg("复制")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void copyHoveredChip()}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  {copiedChip ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
                </button>
                {hoveredChip.variant === "quote" && hoveredChip.quoteId && (
                  <button
                    type="button"
                    aria-label={msg("移除引用")}
                    title={msg("移除引用")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => removeQuoteFromDraft(hoveredChip.quoteId)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                  >
                    <IconX size={13} />
                  </button>
                )}
              </div>
            </div>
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
            role="textbox"
            aria-multiline="true"
            aria-label={msg("消息输入框")}
            spellCheck={false}
            onInput={() => {
              if (isComposingRef.current) return;
              if (syncDomToStore()) {
                hasEditedInEpochRef.current = true;
              }
              refreshTrigger();
            }}
            onCompositionStart={() => {
              ime.onCompositionStart();
              setShowPlaceholder(false);
            }}
            onCompositionEnd={() => {
              ime.onCompositionEnd();
              if (syncDomToStore()) {
                hasEditedInEpochRef.current = true;
              }
              refreshTrigger();
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => {
              if (dismissedTriggerRef.current && event.key === "Escape") {
                dismissedTriggerRef.current = false;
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
            }}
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
          hidden
          onChange={(event) => {
            if (event.target.files) void attachBrowserFiles(event.target.files);
            event.target.value = "";
          }}
        />

        {/* Bottom Toolbar (exact Kimi Code layout) */}
        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          {/* Left Controls */}
          <div className="-ml-1.5 flex min-w-0 items-center gap-0.5">
            {/* Single circular + button */}
            <div ref={plusRootRef} hidden={acpTab && !allowUploads && !allowSide} className="relative shrink-0">
              <button
                type="button"
                title={msg("添加")}
                aria-label={msg("添加")}
                onClick={() => {
                  const next = !plusOpen;
                  setPlusOpen(next);
                  setPlusView("root");
                  setSkillQuery("");
                  setModelOpen(false);
                  setUsageOpen(false);
                  if (next && !acpTab && !extensions) {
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
                <div className="popover-panel absolute bottom-full left-0 z-30 mb-2 w-[290px] p-1.5">
                  {plusView === "root" && (
                    <div className="flex flex-col gap-0.5">
                      {allowUploads && <button
                        type="button"
                        onClick={() => void handlePickFiles()}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconPaperclip size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-ui font-medium text-ink">{msg("文件")}</div>
                          <div className="text-ui-xs text-muted">{allowFiles ? rejectsImages(tab) ? msg("上传文件") : msg("上传文件或图片") : msg("上传图片")}</div>
                        </div>
                      </button>}

                      {!acpTab && <>
                      <button
                        type="button"
                        onClick={() => {
                          setPlusView("skills");
                          setSkillQuery("");
                          void refreshExtensions(tab.cwd || null);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconSparkles size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-ui font-medium text-ink">{msg("技能")}</div>
                          <div className="text-ui-xs text-muted">{msg("选择技能")}</div>
                        </div>
                        <span className="rounded-full bg-surface px-1.5 py-0.5 text-code-sm text-muted">
                          {extensions?.skills.length ?? 0}
                        </span>
                        <IconChevronRight size={14} className="shrink-0 text-muted" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setPlusView("plugins");
                          void refreshExtensions(tab.cwd || null);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconPuzzle size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-ui font-medium text-ink">{msg("插件")}</div>
                          <div className="text-ui-xs text-muted">{msg("已安装插件与命令")}</div>
                        </div>
                        <span className="rounded-full bg-surface px-1.5 py-0.5 text-code-sm text-muted">
                          {plugins.length}
                        </span>
                        <IconChevronRight size={14} className="shrink-0 text-muted" />
                      </button>

                      <div className="my-1 border-t border-line" />

                      <button
                        type="button"
                        onClick={() => {
                          void setMode(modeValue === "plan" ? "default" : "plan");
                          setPlusOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <PermissionModeIcon
                          mode="plan"
                          size={16}
                          className={`shrink-0 ${modeValue === "plan" ? "text-blue" : "text-muted"}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-ui font-medium text-ink">{msg("计划")}</div>
                          <div className="text-ui-xs text-muted">{msg("启用计划模式")}</div>
                        </div>
                        {modeValue === "plan" && (
                          <IconCheckCircle size={15} className="shrink-0 text-blue" />
                        )}
                      </button>
                      </>}

                      {allowSide && <button
                        type="button"
                        onClick={() => {
                          openSideChat(tab.id);
                          setPlusOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconSideChat size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-ui font-medium text-ink">{msg("侧边聊天")}</div>
                          <div className="text-ui-xs text-muted">{msg("/btw 不污染主上下文")}</div>
                        </div>
                      </button>}
                    </div>
                  )}

                  {plusView === "skills" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => setPlusView("root")}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink"
                          aria-label={msg("返回")}
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-ui font-medium text-ink">{msg("技能")}</span>
                      </div>
                      <div className="flex items-center gap-2 rounded-lg border border-line-default bg-canvas/80 px-2.5 py-1.5">
                        <IconSearch size={13} className="shrink-0 text-muted" />
                        <input
                          type="text"
                          value={skillQuery}
                          onChange={(e) => setSkillQuery(e.target.value)}
                          placeholder={msg("搜索技能...")}
                          autoFocus
                          className="w-full bg-transparent text-ui-sm text-ink outline-none placeholder:text-subtle"
                        />
                      </div>
                      <div className="max-h-[250px] overflow-y-auto">
                        {filteredSkills.length === 0 ? (
                          <div className="px-2.5 py-4 text-center text-ui-sm text-muted">
                            {msg("暂无匹配的技能")}
                          </div>
                        ) : (
                          filteredSkills.map((skill) => (
                            <button
                              key={`${skill.scope}:${skill.slug}`}
                              type="button"
                              onClick={() => insertSlashCommandFromMenu(skill.slug)}
                              className="flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono text-ui-sm font-medium text-ink">
                                  /{skill.slug}
                                </span>
                                <span className="shrink-0 rounded bg-surface px-1.5 py-0.2 text-ui-xs text-muted">
                                  {SCOPE_LABELS[skill.scope] ?? skill.scope}
                                </span>
                              </div>
                              {skill.name && skill.name !== skill.slug && (
                                <div className="truncate text-ui-xs text-ink/80">{skill.name}</div>
                              )}
                              {skill.description && (
                                <div className="line-clamp-2 text-ui-xs leading-snug text-muted">
                                  {skill.description}
                                </div>
                              )}
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {plusView === "plugins" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => setPlusView("root")}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink"
                          aria-label={msg("返回")}
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-ui font-medium text-ink">{msg("插件与命令")}</span>
                      </div>
                      <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-0.5">
                        {plugins.length === 0 ? (
                          <div className="px-2.5 py-4 text-center text-ui-sm text-muted">
                            {msg("暂未安装插件")}
                          </div>
                        ) : (
                          plugins.map((plugin) => (
                            <div
                              key={plugin.id}
                              className="rounded-lg border border-line bg-surface/60 p-2.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-ui-sm font-medium text-ink">
                                  {plugin.name}
                                </span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <span className="rounded bg-surface-elevated px-1.5 py-0.2 text-code-sm text-muted">
                                    v{plugin.version}
                                  </span>
                                  <span className="rounded bg-surface-elevated px-1.5 py-0.2 text-ui-xs text-muted">
                                    {SCOPE_LABELS[plugin.scope] ?? plugin.scope}
                                  </span>
                                </div>
                              </div>
                              {plugin.description && (
                                <div className="mt-1 line-clamp-2 text-ui-xs leading-snug text-muted">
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
                                      className="rounded-md border border-line bg-surface-elevated px-1.5 py-0.5 text-code-sm text-ink transition-colors hover:bg-hover"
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
                                      className="rounded-md border border-line bg-surface-elevated px-1.5 py-0.5 text-code-sm text-blue transition-colors hover:bg-blue-soft"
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
              const modeVal = tab.live
                ? (tab.acpSkipPermissions ? ACP_TURBO_MODE : modeOption.currentValue)
                : (tab.acpConfig[modeOption.id] ?? modeOption.currentValue);
              const inLiveTurbo = tab.live && modeVal === ACP_TURBO_MODE;
              const liveBusy = tab.live && (running || blocked);
              const lockTrigger = switchingMode || ((inLiveTurbo || tab.harness === "codex") && liveBusy);
              return (
                <AcpOptionPill
                  option={modeOption}
                  value={modeVal}
                  includeTurbo={tab.harness === "antigravity" && !liveBusy}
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
            })() : selectOptions.length === 0 && !tab.live && hasCapability(tab.harness, "model.switch") ? <span className="text-ui-sm text-subtle">{msg("首次发送后可选择模型与模式")}</span> : tab.harness === "antigravity" ? <span className="text-ui-sm text-subtle">{msg("首次发送后可选择模式")}</span> : null) : (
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
                      acpModelOption && acpModelValue !== undefined
                        ? acpOptionValueLabel(acpModelOption, acpModelValue)
                        : harnessLabel(tab.harness)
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
                disabled={submitMode === "disabled" || submitMode === "images_unsupported"}
                onClick={handleSubmit}
                aria-label={running && !isBtwDraft ? msg("加入排队") : msg("发送")}
                title={
                  submitMode === "images_unsupported"
                    ? msg("此运行环境不支持图片")
                    : running && !isBtwDraft
                      ? msg("加入排队 (Enter)")
                      : msg("发送 (Enter)")
                }
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink transition-[background-color,color,opacity,transform] hover:opacity-90 active:scale-[0.94] disabled:bg-hover disabled:text-subtle disabled:opacity-100 disabled:active:scale-100"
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
                <IconQuote size={12} className="shrink-0 opacity-85" />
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

      {previewImage &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={msg("图片预览")}
            onClick={() => setPreviewImageId(null)}
            className="fixed inset-0 z-50 flex flex-col items-center justify-between bg-black/82 p-5 backdrop-blur-[3px]"
          >
            {/* Top info & close bar */}
            <div
              onClick={(event) => event.stopPropagation()}
              className="flex w-full max-w-[1100px] items-center justify-between gap-4"
            >
              <div className="flex min-w-0 items-center gap-2.5 text-[13px] text-white/90">
                <span className="shrink-0 rounded-full bg-white/14 px-2 py-0.5 font-mono text-[11.5px] font-medium text-white">
                  {attachmentDisplayLabel(previewImage)}
                </span>
                {previewImage.name &&
                  previewImage.name !== attachmentDisplayLabel(previewImage) &&
                  previewImage.name !== "图片" && (
                    <span className="truncate text-white/75" title={previewImage.name}>
                      {previewImage.name}
                    </span>
                  )}
                {formatFileSize(previewImage.size) && (
                  <span className="shrink-0 font-mono text-[11.5px] text-white/55">
                    {formatFileSize(previewImage.size)}
                  </span>
                )}
                {previewableImages.length > 1 && (
                  <span className="shrink-0 font-mono text-[11.5px] text-white/60">
                    {previewIndex + 1} / {previewableImages.length}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPreviewImageId(null)}
                aria-label={msg("关闭预览")}
                title={msg("关闭 (Esc)")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white"
              >
                <IconX size={18} />
              </button>
            </div>

            {/* Center image + prev/next controls */}
            <div className="relative flex min-h-0 w-full flex-1 items-center justify-center px-12 py-4">
              {previewableImages.length > 1 && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    const prevIdx =
                      (previewIndex - 1 + previewableImages.length) % previewableImages.length;
                    setPreviewImageId(previewableImages[prevIdx].id);
                  }}
                  aria-label={msg("上一张")}
                  title={msg("上一张 (←)")}
                  className="absolute left-1 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <IconChevronRight size={22} className="rotate-180" />
                </button>
              )}

              <img
                src={`data:${previewImage.mediaType};base64,${previewImage.data}`}
                alt={attachmentDisplayLabel(previewImage)}
                draggable={false}
                onClick={(event) => event.stopPropagation()}
                className="max-h-[calc(100vh-156px)] max-w-[calc(100vw-136px)] select-none rounded-[10px] object-contain shadow-2xl ring-1 ring-white/12"
              />

              {previewableImages.length > 1 && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    const nextIdx = (previewIndex + 1) % previewableImages.length;
                    setPreviewImageId(previewableImages[nextIdx].id);
                  }}
                  aria-label={msg("下一张")}
                  title={msg("下一张 (→)")}
                  className="absolute right-1 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <IconChevronRight size={22} />
                </button>
              )}
            </div>

            {/* Bottom thumbnail filmstrip (only when >1 image) */}
            {previewableImages.length > 1 ? (
              <div
                onClick={(event) => event.stopPropagation()}
                className="flex max-w-full items-center gap-1.5 overflow-x-auto rounded-[12px] bg-black/45 px-2 py-1.5 ring-1 ring-white/10"
              >
                {previewableImages.map((img) => {
                  const active = img.id === previewImage.id;
                  return (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() => setPreviewImageId(img.id)}
                      aria-label={msg("查看{label}", { label: attachmentDisplayLabel(img) })}
                      aria-current={active ? "true" : undefined}
                      className={`relative h-10 w-10 shrink-0 overflow-hidden rounded-[7px] transition-all ${
                        active
                          ? "ring-2 ring-white opacity-100"
                          : "opacity-55 hover:opacity-90"
                      }`}
                    >
                      <img
                        src={`data:${img.mediaType};base64,${img.data}`}
                        alt={attachmentDisplayLabel(img)}
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                      <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded-full bg-black/75 px-1 font-mono text-[9px] leading-[13px] text-white">
                        {img.index}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="h-4" />
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
