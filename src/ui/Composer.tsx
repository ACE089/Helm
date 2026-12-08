import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  bridge,
  type PluginItem,
  type SkillItem,
  type UiMode,
} from "../bridge";
import { useApp, type TabState } from "../app-store";
import { HARNESSES, acpOptionValueLabel, harnessLabel, isAcp, type HarnessId } from "../harness";
import type { AcpConfigOption } from "../bridge/types";
import { isUntouchedNewChat } from "../provider/model-catalog";
import { resolveCatalogModels } from "../provider/model-catalog";
import { collectPromptHistory, stepPromptHistory } from "../chat/input-history";
import {
  attachmentDisplayLabel,
  reconcileEditingQueueIndex,
  resolveComposerPermissionMode,
  resolveComposerSubmitMode,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
  type EditingQueueTarget,
} from "../chat/composer-model";
import { ContextUsageTrigger } from "./ContextUsagePopover";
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
  IconHarnessClaude,
  IconHarnessAntigravity,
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

const MODE_OPTIONS: PillOption[] = PERMISSION_MODE_META.map((item) => ({
  ...item,
  icon: <PermissionModeIcon mode={item.value} size={16} />,
}));

const EFFORT_LABELS: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
};

const ACP_PERMISSION_MODES: Record<string, UiMode> = {
  default: "default",
  "accept-edits": "acceptEdits",
  auto: "auto",
  plan: "plan",
};

const SCOPE_LABELS: Record<string, string> = {
  user: "用户",
  project: "项目",
  plugin: "插件",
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

interface SlashSuggestion {
  key: string;
  name: string;
  description: string;
  badge: string;
}

interface HoveredChip {
  text: string;
  kind: AttachmentKind;
  left: number;
  top: number;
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

function readImageAttachment(file: File): Promise<AttachmentItem> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const comma = url.indexOf(",");
      const header = comma >= 0 ? url.slice(0, comma) : "";
      const data = comma >= 0 ? url.slice(comma + 1) : "";
      const semi = header.indexOf(";");
      const mediaType = semi > 5 ? header.slice(5, semi) : file.type || "image/png";
      resolve({
        id: makeLocalId("img"),
        kind: "image",
        index: 1,
        name: file.name || "图片",
        size: file.size,
        mediaType,
        data,
      });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function segmentsKey(segments: DraftSegment[]): string {
  return JSON.stringify(
    segments.map((segment) =>
      segment.type === "text"
        ? ["t", segment.text]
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

function createMentionChipElement(
  mention: Extract<DraftSegment, { type: "mention" }>,
): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.className = "mention-chip cursor-pointer align-baseline";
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
    } else {
      editor.appendChild(createMentionChipElement(seg));
    }
  }
}

function parseDomToSegments(root: HTMLElement): DraftSegment[] {
  const raw: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = raw[raw.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      raw.push({ type: "text", text });
    }
  };

  const endsWithNewline = (): boolean => {
    const last = raw[raw.length - 1];
    return Boolean(last && last.type === "text" && last.text.endsWith("\n"));
  };

  const walk = (container: Node, isRoot: boolean) => {
    const children = Array.from(container.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node.nodeType === Node.TEXT_NODE) {
        pushText(node.textContent ?? "");
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;

      if (el.classList.contains("mention-chip") || el.dataset.attachmentId) {
        raw.push({
          type: "mention",
          attachmentId: el.dataset.attachmentId || el.dataset.mentionId || "",
          label: el.dataset.label || el.textContent || "",
          ...(el.dataset.path ? { path: el.dataset.path } : {}),
          kind: (el.dataset.kind as AttachmentKind) || "file",
        });
        continue;
      }

      if (el.nodeName === "BR") {
        if (isRoot) {
          if (children.length === 1) continue;
          const prev = children[i - 1];
          const isTrailingSentinel =
            i === children.length - 1 &&
            ((prev && prev.nodeName === "BR") || endsWithNewline());
          if (isTrailingSentinel) continue;
        } else if (children.length === 1) {
          continue;
        }
        pushText("\n");
        continue;
      }

      if (el.nodeName === "DIV" || el.nodeName === "P") {
        if (i > 0 || raw.length > 0) {
          pushText("\n");
        }
        walk(el, false);
        continue;
      }

      walk(el, false);
    }
  };

  walk(root, true);
  return raw.filter((seg) => seg.type === "mention" || seg.text.length > 0);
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
        if (el.classList.contains("mention-chip") || el.nodeName === "BR") return true;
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
  if (!anchor || !editor.contains(anchor) || anchor.nodeType !== Node.TEXT_NODE) return null;

  const textNode = anchor as Text;
  const offset = sel.anchorOffset;
  const before = (textNode.textContent ?? "").slice(0, offset);

  const atMatch = before.match(/(^|\s)@([^\s]*)$/);
  if (atMatch) {
    return {
      kind: "at",
      query: atMatch[2],
      textNode,
      startOffset: offset - atMatch[2].length - 1,
      endOffset: offset,
    };
  }

  if (!hasContentBeforeNode(editor, textNode)) {
    const slashMatch = before.match(/^\/([^\s]*)$/);
    if (slashMatch) {
      return {
        kind: "slash",
        query: slashMatch[1],
        textNode,
        startOffset: 0,
        endOffset: offset,
      };
    }
  }

  return null;
}

function KindIcon({ kind, size = 14 }: { kind: AttachmentKind; size?: number }) {
  if (kind === "image") return <IconImage size={size} />;
  if (kind === "video") return <IconVideo size={size} />;
  return <IconFile size={size} />;
}

function isCaretOnEdgeLine(editor: HTMLElement, edge: "first" | "last"): boolean {
  if (!editor.textContent && !editor.querySelector(".mention-chip")) return true;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !editor.contains(sel.anchorNode)) {
    return true;
  }
  const current = sel.getRangeAt(0);
  if (edge === "first") {
    const preRange = document.createRange();
    preRange.setStart(editor, 0);
    preRange.setEnd(current.startContainer, current.startOffset);
    if (preRange.toString().includes("\n")) return false;
    const frag = preRange.cloneContents();
    return frag.querySelector("br, div, p") === null;
  }

  const postRange = document.createRange();
  postRange.setStart(current.endContainer, current.endOffset);
  postRange.setEnd(editor, editor.childNodes.length);
  if (postRange.toString().includes("\n")) return false;
  const frag = postRange.cloneContents();
  if (frag.querySelector("div, p")) return false;
  const brs = frag.querySelectorAll("br");
  if (brs.length > 1) return false;
  if (brs.length === 1) {
    let sibling = brs[0].nextSibling;
    while (sibling) {
      if (sibling.nodeType !== Node.TEXT_NODE || (sibling.textContent ?? "").length > 0) {
        return false;
      }
      sibling = sibling.nextSibling;
    }
  }
  return true;
}

function QueuedPromptsDock({
  tabId,
  running,
  canLaunch,
  queuedPrompts,
  injectedPrompts,
  onSteerNow,
  onUpdate,
  onRemove,
}: {
  tabId: string;
  running: boolean;
  canLaunch: boolean;
  queuedPrompts: string[];
  injectedPrompts: string[];
  onSteerNow: (index: number) => void;
  onUpdate: (index: number, text: string) => void;
  onRemove: (index: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [editing, setEditing] = useState<EditingQueueTarget | null>(null);
  const [editText, setEditText] = useState("");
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
      return next;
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

  const startEdit = (index: number, prompt: string) => {
    setCollapsed(false);
    setEditing({ index, original: prompt });
    setEditText(prompt);
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditText("");
  };

  const commitEdit = () => {
    if (editing === null) return;
    onUpdate(editing.index, editText);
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

  const helperText = running ? "当前回复完成后自动发送" : "点击 → 立即发送";

  return (
    <div className="overflow-hidden rounded-[16px] border border-line bg-surface-2">
      {injectedPrompts.length > 0 && (
        <div
          className={`flex flex-col divide-y divide-line/40 ${
            queuedPrompts.length > 0 ? "border-b border-line/60 bg-surface/60" : ""
          }`}
        >
          {injectedPrompts.map((prompt, idx) => (
            <div
              key={`injected-${idx}-${prompt.slice(0, 24)}`}
              className="flex items-center gap-2 px-3.5 py-2 text-[12.5px]"
            >
              <span className="spinner !h-3 !w-3 shrink-0" aria-hidden="true" />
              <span className="shrink-0 font-medium text-muted">已发送，等待当前步骤生效：</span>
              <span className="min-w-0 flex-1 truncate text-ink" title={prompt}>
                {prompt}
              </span>
            </div>
          ))}
        </div>
      )}

      {queuedPrompts.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开排队消息" : "收起排队消息"}
            title={collapsed ? "展开排队消息" : "收起排队消息"}
            className={`group flex w-full items-center justify-between gap-2 px-3.5 text-left transition-colors ${
              collapsed ? "py-2.5" : "pb-1.5 pt-2.5"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[13px] font-medium leading-none text-ink">
                排队消息
              </span>
              <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-active/80 px-1.5 font-mono text-[11px] font-medium leading-none text-ink/75">
                {queuedPrompts.length}
              </span>
              <span className="truncate text-[12px] text-muted">{helperText}</span>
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
                return (
                  <div
                    key={`${index}-${prompt.slice(0, 24)}`}
                    className="flex items-start gap-3 px-3.5 py-1.5"
                  >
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
                            title="保存 (Enter)"
                            aria-label="保存"
                            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          >
                            <IconCheck size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={cancelEdit}
                            title="取消 (Esc)"
                            aria-label="取消"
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
                          title={prompt}
                        >
                          {prompt}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={!canLaunch}
                            onClick={() => onSteerNow(index)}
                            title={running ? "立即发送到当前会话（将在工具边界或本轮结束后生效）" : "立即发送"}
                            aria-label={running ? "立即注入当前会话" : "立即发送"}
                            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          >
                            <IconArrowRight size={14.5} />
                          </button>
                          <button
                            type="button"
                            onClick={() => startEdit(index, prompt)}
                            title="编辑"
                            aria-label="编辑"
                            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                          >
                            <IconPencil size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemove(index)}
                            title="删除"
                            aria-label="删除"
                            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                          >
                            <IconTrash size={14} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function AcpOptionPill({ option, value, onChange }: { option: AcpConfigOption; value: string; onChange: (value: string) => void }) {
  const options = option.options.map((item) => ({
    value: item.value,
    label: acpOptionValueLabel(option, item.value),
    ...(item.description ? { description: item.description } : {}),
  }));
  const category = option.category ?? option.id;
  const mode = category === "mode" && Object.hasOwn(ACP_PERMISSION_MODES, value)
    ? ACP_PERMISSION_MODES[value]
    : undefined;
  const label = options.find((item) => item.value === value)?.label ?? value;
  return (
    <PillMenu
      icon={mode ? <PermissionModeIcon mode={mode} size={14} /> : undefined}
      label={category === "thought_level" ? `思考 · ${label}` : label}
      value={value}
      options={options}
      onChange={onChange}
    />
  );
}

export function Composer({
  tab,
  draggingOver = false,
}: {
  tab: TabState;
  draggingOver?: boolean;
}) {
  const guard = useApp((state) => state.guard);
  const lastInit = useApp((state) => state.lastInit);
  const initModelCache = useApp((state) => state.initModelCache);
  const provider = useApp((state) => state.provider);
  const extensions = useApp((state) => state.extensions);
  const harnessCatalog = useApp((state) => state.harnessCatalog);
  const harnessStatuses = useApp((state) => state.harnessStatuses);
  const {
    send,
    stop,
    updateQueuedPrompt,
    removeQueuedPrompt,
    sendQueuedNow,
    setDraftSegments,
    addAttachments,
    addFilePaths,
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusRootRef = useRef<HTMLDivElement>(null);
  const modelRootRef = useRef<HTMLDivElement>(null);

  const ime = useImeGuard();
  const isComposingRef = ime.isComposingRef;
  const savedRangeRef = useRef<Range | null>(null);
  const lastSyncedKeyRef = useRef<string>("");
  const dragDepthRef = useRef(0);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const historyIndexRef = useRef(-1);
  const savedDraftRef = useRef("");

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

  const init = tab.chat.init ?? lastInit;
  const models = useMemo(
    () =>
      resolveCatalogModels({
        tabInit: tab.chat.init,
        lastInit,
        initModelCache,
        provider,
      }),
    [tab.chat.init, lastInit, initModelCache, provider],
  );
  const activeModelValue = tab.model ?? "default";
  const model = models.find((item) => item.value === activeModelValue) ?? models[0];
  const effortLevels = model?.supportedEffortLevels ?? [];
  const acpTab = isAcp(tab.harness);
  const commands = useMemo(() => acpTab ? tab.chat.acp?.commands ?? [] : init?.commands ?? [], [acpTab, tab.chat.acp?.commands, init]);
  const acpOptions = (tab.live ? tab.chat.acp?.configOptions : harnessCatalog[tab.harness]?.configOptions) ?? [];
  const selectOptions = acpOptions.filter((option) => !option.type || option.type === "select");
  const modeOption = selectOptions.find((option) => (option.category ?? option.id) === "mode");
  const otherOptions = selectOptions.filter((option) => option !== modeOption).sort((a, b) => {
    const priority = (option: AcpConfigOption) => ({ model: 0, thought_level: 1 } as Record<string, number>)[option.category ?? option.id] ?? 2;
    return priority(a) - priority(b);
  });

  const running =
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    tab.injectedPrompts.length > 0;
  const canLaunch = acpTab || guard?.canLaunch === true;
  const blocked = tab.chat.pending.length > 0;
  const isDragging = draggingOver || localDragOver;

  const modeValue: UiMode = resolveComposerPermissionMode({
    mode: tab.mode,
    cliMode: tab.chat.cliMode,
    live: tab.live,
  });
  const modeLabel = MODE_OPTIONS.find((option) => option.value === modeValue)?.label ?? "询问";
  const lockReason =
    guard?.reachable === false ? "ClaudeGuard 未运行" : (guard?.reason ?? "正在检查 ClaudeGuard");

  const promptHistory = useMemo(
    () => collectPromptHistory(tab.chat.items),
    [tab.chat.items],
  );

  const resetHistory = useCallback(() => {
    historyIndexRef.current = -1;
    savedDraftRef.current = "";
  }, []);

  useEffect(() => {
    resetHistory();
  }, [tab.id, resetHistory]);

  // Sync external segment updates (tab switch, send clear, recall, removeAttachment) to DOM
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    const key = `${tab.id}\0${segmentsKey(tab.segments)}`;
    if (key === lastSyncedKeyRef.current) return;
    renderSegmentsToDom(editor, tab.segments);
    lastSyncedKeyRef.current = key;
    savedRangeRef.current = null;
    setTrigger(null);
    setHoveredChip(null);
  }, [tab.id, tab.segments]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!plusOpen && !modelOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (plusOpen && !plusRootRef.current?.contains(target)) {
        setPlusOpen(false);
      }
      if (modelOpen && !modelRootRef.current?.contains(target)) {
        setModelOpen(false);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        setPlusOpen(false);
        setModelOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusOpen, modelOpen]);

  useEffect(() => {
    return () => {
      if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    };
  }, []);

  // Fetch project files for @ autocomplete
  useEffect(() => {
    if (!trigger || trigger.kind !== "at" || !tab.cwd) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      bridge
        .listProjectFiles(tab.cwd, trigger.query)
        .then((files) => {
          if (!cancelled) setProjectFiles(files.slice(0, 12));
        })
        .catch(() => {
          if (!cancelled) setProjectFiles([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trigger, tab.cwd]);

  const atSuggestions = useMemo<AtSuggestion[]>(() => {
    if (!trigger || trigger.kind !== "at") return [];
    const q = trigger.query.trim().toLowerCase();
    const matchedAttachments: AtSuggestion[] = tab.attachments
      .filter((att) => {
        if (!q) return true;
        const label = attachmentDisplayLabel(att).toLowerCase();
        return (
          label.includes(q) ||
          att.name.toLowerCase().includes(q) ||
          (att.path?.toLowerCase().includes(q) ?? false)
        );
      })
      .map((attachment) => ({
        kind: "attachment",
        key: `att:${attachment.id}`,
        attachment,
      }));

    const matchedFiles: AtSuggestion[] = projectFiles.map((relPath) => ({
      kind: "projectFile",
      key: `file:${relPath}`,
      relPath,
    }));

    return [...matchedAttachments, ...matchedFiles];
  }, [trigger, tab.attachments, projectFiles]);

  const slashSuggestions = useMemo<SlashSuggestion[]>(() => {
    if (!trigger || trigger.kind !== "slash") return [];
    const q = trigger.query.trim().toLowerCase();
    const seen = new Set<string>();
    const all: SlashSuggestion[] = [];

    const addEntry = (entry: SlashSuggestion) => {
      const normalized = entry.name.replace(/^\//, "");
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);
      all.push({ ...entry, name: normalized });
    };

    addEntry({
      key: "builtin:btw",
      name: "btw",
      description: "侧边聊天 · 不污染主上下文",
      badge: "内置",
    });

    for (const skill of acpTab ? [] : extensions?.skills ?? []) {
      addEntry({
        key: `skill:${skill.scope}:${skill.slug}`,
        name: skill.slug,
        description: skill.description || skill.name,
        badge: SCOPE_LABELS[skill.scope] ?? skill.scope,
      });
    }

    for (const cmd of commands) {
      addEntry({
        key: `cmd:${cmd.name}`,
        name: cmd.name,
        description: cmd.description || "斜杠命令",
        badge: "命令",
      });
    }

    const filtered = q
      ? all.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q),
        )
      : all;

    filtered.sort((a, b) => {
      const aStarts = q && a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = q && b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return aStarts - bStarts;
    });

    return filtered.slice(0, 14);
  }, [trigger, extensions, commands, acpTab]);

  const activeSuggestionCount =
    trigger?.kind === "at"
      ? atSuggestions.length
      : trigger?.kind === "slash"
        ? slashSuggestions.length
        : 0;

  useEffect(() => {
    setSelectedIndex(0);
  }, [trigger?.kind, trigger?.query, activeSuggestionCount]);

  const saveCaretPosition = useCallback(() => {
    const editor = editorRef.current;
    const sel = window.getSelection();
    if (!editor || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editor.contains(range.startContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  const syncDomToStore = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    const parsed = parseDomToSegments(editor);
    if (parsed.length === 0 && !editor.querySelector(".mention-chip") && (editor.textContent ?? "") === "") {
      editor.innerHTML = "";
    }
    const nextKey = `${tab.id}\0${segmentsKey(parsed)}`;
    lastSyncedKeyRef.current = nextKey;
    setDraftSegments(parsed);
  }, [tab.id, setDraftSegments]);

  const refreshTrigger = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    saveCaretPosition();
    setTrigger(detectEditorTrigger(editor));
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

  const placeCaretAtEnd = useCallback((editor: HTMLElement) => {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    savedRangeRef.current = range.cloneRange();
  }, []);

  const insertMentionAtCaret = useCallback(
    (attachment: AttachmentItem) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      const range = getInsertionRange(editor);
      range.deleteContents();

      const chip = createMentionChipElement({
        type: "mention",
        attachmentId: attachment.id,
        label: attachmentDisplayLabel(attachment),
        path: attachment.path,
        kind: attachment.kind,
      });
      const space = document.createTextNode(" ");

      const frag = document.createDocumentFragment();
      frag.appendChild(chip);
      frag.appendChild(space);
      range.insertNode(frag);

      resetHistory();
      placeCaretAfterNode(space);
      syncDomToStore();
      setTrigger(null);
    },
    [getInsertionRange, placeCaretAfterNode, resetHistory, syncDomToStore],
  );

  const insertTextAtCaret = useCallback(
    (text: string) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      const range = getInsertionRange(editor);
      range.deleteContents();
      const textNode = document.createTextNode(text);
      range.insertNode(textNode);
      resetHistory();
      placeCaretAfterNode(textNode);
      syncDomToStore();
      setTrigger(null);
    },
    [getInsertionRange, placeCaretAfterNode, resetHistory, syncDomToStore],
  );

  const replaceTriggerWithMention = useCallback(
    (active: ActiveTrigger, attachment: AttachmentItem) => {
      const editor = editorRef.current;
      if (!editor || !editor.contains(active.textNode)) {
        insertMentionAtCaret(attachment);
        return;
      }
      editor.focus();
      const range = document.createRange();
      const maxLen = active.textNode.length;
      range.setStart(active.textNode, Math.min(active.startOffset, maxLen));
      range.setEnd(active.textNode, Math.min(active.endOffset, maxLen));
      range.deleteContents();

      const chip = createMentionChipElement({
        type: "mention",
        attachmentId: attachment.id,
        label: attachmentDisplayLabel(attachment),
        path: attachment.path,
        kind: attachment.kind,
      });
      const space = document.createTextNode(" ");
      const frag = document.createDocumentFragment();
      frag.appendChild(chip);
      frag.appendChild(space);
      range.insertNode(frag);

      resetHistory();
      placeCaretAfterNode(space);
      syncDomToStore();
      setTrigger(null);
    },
    [insertMentionAtCaret, placeCaretAfterNode, resetHistory, syncDomToStore],
  );

  const replaceTriggerWithCommand = useCallback(
    (active: ActiveTrigger, commandName: string) => {
      const editor = editorRef.current;
      const inserted = `/${commandName.replace(/^\//, "")} `;
      if (!editor || !editor.contains(active.textNode)) {
        insertTextAtCaret(inserted);
        return;
      }
      editor.focus();
      const range = document.createRange();
      const maxLen = active.textNode.length;
      range.setStart(active.textNode, Math.min(active.startOffset, maxLen));
      range.setEnd(active.textNode, Math.min(active.endOffset, maxLen));
      range.deleteContents();
      const textNode = document.createTextNode(inserted);
      range.insertNode(textNode);
      resetHistory();
      placeCaretAfterNode(textNode);
      syncDomToStore();
      setTrigger(null);
    },
    [insertTextAtCaret, placeCaretAfterNode, resetHistory, syncDomToStore],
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
    },
    [trigger, tab.cwd, tab.id, addAttachments, replaceTriggerWithMention],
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
          if (kind === "image" && file.type.startsWith("image/")) {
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
            name: file.name || "附件",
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
  const imagesUnsupported = acpTab && tab.chat.acp?.supportsImages === false && tab.images.length > 0;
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
      showToast(imagesUnsupported ? "此运行环境不支持图片" : "排队消息暂不支持图片，请等待当前回复完成后发送", "warn");
      return;
    }
    if (submitMode === "disabled") return;
    resetHistory();
    void send();
  }, [submitMode, imagesUnsupported, resetHistory, send, showToast]);

  const handleAcceptSuggestion = useCallback(() => {
    const suggestion = tab.chat.promptSuggestion?.trim();
    if (!suggestion || running || blocked) return;
    resetHistory();
    setDraftSegments([{ type: "text", text: suggestion }]);
    if (canLaunch) {
      void send();
    } else {
      editorRef.current?.focus();
    }
  }, [tab.chat.promptSuggestion, running, blocked, canLaunch, resetHistory, setDraftSegments, send]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (ime.isImeEvent(event)) return;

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
      if (event.key === "ArrowUp") {
        const canEnter =
          historyIndexRef.current === -1 && !tab.draft.trim() && tab.attachments.length === 0;
        const canStep =
          historyIndexRef.current >= 0 && (!editor || isCaretOnEdgeLine(editor, "first"));
        if (canEnter || canStep) {
          const next = stepPromptHistory(
            promptHistory,
            historyIndexRef.current,
            tab.draft,
            savedDraftRef.current,
            "up",
          );
          if (next) {
            event.preventDefault();
            historyIndexRef.current = next.index;
            savedDraftRef.current = next.savedDraft;
            setDraftSegments(next.text ? [{ type: "text", text: next.text }] : []);
            requestAnimationFrame(() => {
              if (editorRef.current) placeCaretAtEnd(editorRef.current);
            });
            return;
          }
        }
      } else if (
        historyIndexRef.current >= 0 &&
        (!editor || isCaretOnEdgeLine(editor, "last"))
      ) {
        const next = stepPromptHistory(
          promptHistory,
          historyIndexRef.current,
          tab.draft,
          savedDraftRef.current,
          "down",
        );
        if (next) {
          event.preventDefault();
          historyIndexRef.current = next.index;
          savedDraftRef.current = next.savedDraft;
          setDraftSegments(next.text ? [{ type: "text", text: next.text }] : []);
          requestAnimationFrame(() => {
            if (editorRef.current) placeCaretAtEnd(editorRef.current);
          });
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
    const imageFiles = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (imageFiles.length > 0) {
      event.preventDefault();
      resetHistory();
      void attachBrowserFiles(imageFiles);
      return;
    }

    event.preventDefault();
    const plain = event.clipboardData.getData("text/plain");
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

  const handleEditorMouseOver = (event: React.MouseEvent<HTMLDivElement>) => {
    const chip = (event.target as HTMLElement | null)?.closest(
      ".mention-chip",
    ) as HTMLElement | null;
    if (!chip || !editorWrapRef.current) return;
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
    setHoveredChip({ text, kind, left: clampedLeft, top });
    setCopiedChip(false);
  };

  const scheduleHoverClose = () => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = setTimeout(() => {
      setHoveredChip(null);
      setCopiedChip(false);
    }, 150);
  };

  const handleEditorMouseOut = (event: React.MouseEvent<HTMLDivElement>) => {
    const fromChip = (event.target as HTMLElement | null)?.closest(".mention-chip");
    if (!fromChip) return;
    const toEl = event.relatedTarget as HTMLElement | null;
    if (toEl && fromChip.contains(toEl)) return;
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

  const unifiedModelLabel =
    effortLevels.length > 0 && tab.effort
      ? `${model?.displayName ?? "Default"} · ${EFFORT_LABELS[tab.effort] ?? tab.effort}`
      : (model?.displayName ?? "Default");

  const placeholderText = !canLaunch
    ? "Guard 闸门关闭，消息不会发出"
    : running
      ? "输入后续消息，按 Enter 加入排队…"
      : "输入消息，@ 引用文件或附件，/ 使用命令，Shift+Enter 换行";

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
        <div className="flex items-center justify-between gap-3 rounded-[12px] border border-warn/35 bg-warn/10 px-3.5 py-2 text-[12.5px]">
          <div className="flex min-w-0 items-center gap-2 text-warn">
            <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
            <span className="truncate">Guard 闸门关闭，消息不会发出 · {lockReason}</span>
          </div>
          <button
            type="button"
            onClick={() => void bridge.openGuardApp()}
            className="shrink-0 rounded-lg border border-warn/40 bg-surface-elevated px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
          >
            打开 ClaudeGuard
          </button>
        </div>
      )}

      {/* Queued follow-up messages */}
      <QueuedPromptsDock
        tabId={tab.id}
        running={running}
        canLaunch={canLaunch}
        queuedPrompts={tab.queuedPrompts}
        injectedPrompts={tab.injectedPrompts}
        onSteerNow={(index) => void sendQueuedNow(index, tab.id)}
        onUpdate={(index, text) => updateQueuedPrompt(index, text, tab.id)}
        onRemove={(index) => removeQueuedPrompt(index, tab.id)}
      />

      {/* Prompt suggestion chip */}
      {!acpTab && tab.chat.promptSuggestion && !running && !blocked && (
        <button
          type="button"
          onClick={handleAcceptSuggestion}
          title={canLaunch ? "点击直接发送，或在空输入框按 Tab 填入编辑" : "点击填入输入框"}
          className="group flex w-full items-center gap-2 rounded-[10px] border border-line bg-surface/75 px-3 py-1.5 text-left text-[12.5px] transition-colors hover:border-line-strong hover:bg-hover"
        >
          <IconSparkles size={13} className="shrink-0 text-blue" />
          <span className="shrink-0 font-medium text-muted">建议：</span>
          <span className="min-w-0 flex-1 truncate text-ink/90 group-hover:text-ink">
            {tab.chat.promptSuggestion}
          </span>
          <span className="shrink-0 rounded border border-line bg-canvas px-1.5 py-px font-mono text-[10.5px] text-subtle">
            Tab 填入
          </span>
        </button>
      )}

      {/* @ / Autocomplete Popup */}
      {trigger && activeSuggestionCount > 0 && (
        <div className="popover-panel absolute bottom-full left-0 z-30 mb-2 max-h-[280px] w-full max-w-[460px] overflow-y-auto p-1.5">
          {trigger.kind === "at" ? (
            <>
              {atSuggestions.some((s) => s.kind === "attachment") && (
                <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted">
                  当前附件
                </div>
              )}
              {atSuggestions.map((item, index) => {
                const isFirstProjectFile =
                  item.kind === "projectFile" &&
                  (index === 0 || atSuggestions[index - 1]?.kind !== "projectFile");
                const active = index === selectedIndex;
                return (
                  <div key={item.key}>
                    {isFirstProjectFile && (
                      <div className="mt-1 px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted">
                        项目文件
                      </div>
                    )}
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => chooseAtSuggestion(item)}
                      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                        active ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60"
                      }`}
                    >
                      <span className="shrink-0 text-muted">
                        {item.kind === "attachment" ? (
                          <KindIcon kind={item.attachment.kind} size={14} />
                        ) : (
                          <IconFile size={14} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">
                        {item.kind === "attachment"
                          ? attachmentDisplayLabel(item.attachment)
                          : item.relPath}
                      </span>
                      {item.kind === "attachment" && item.attachment.path && (
                        <span className="max-w-[160px] truncate text-[11px] text-subtle">
                          {item.attachment.name}
                        </span>
                      )}
                    </button>
                  </div>
                );
              })}
            </>
          ) : (
            <>
              <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted">
                命令与技能
              </div>
              {slashSuggestions.map((item, index) => {
                const active = index === selectedIndex;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => chooseSlashSuggestion(item)}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12.5px] font-medium text-ink">
                          /{item.name}
                        </span>
                        <span className="rounded bg-surface px-1.5 py-0.2 text-[10.5px] text-muted">
                          {item.badge}
                        </span>
                      </div>
                      {item.description && (
                        <div className="truncate text-[11.5px] text-muted">{item.description}</div>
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
        className={`composer-card relative px-3.5 pb-3.5 pt-3 ${
          isDragging
            ? "!border-dashed !border-blue bg-blue-soft/30 shadow-[0_0_0_3px_var(--blue-soft)]"
            : ""
        }`}
      >
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[16px] bg-blue-soft/30 backdrop-blur-[1px]">
            <div className="rounded-full border border-blue/40 bg-surface-elevated px-4 py-1.5 text-[13px] font-medium text-blue shadow-sm">
              松开以上传文件或图片
            </div>
          </div>
        )}

        {/* Top Attachment Tray */}
        {tab.attachments.length > 0 && (
          <div className="mb-2.5 flex flex-wrap items-center gap-2.5">
            {tab.attachments.map((att) => {
              const displayLabel = attachmentDisplayLabel(att);
              const sizeText = formatFileSize(att.size);
              return (
                <div key={att.id} className="group relative">
                  {att.kind === "image" ? (
                    <div className="relative h-16 w-16 overflow-hidden rounded-[12px] border border-line bg-surface">
                      {att.data && att.mediaType ? (
                        <img
                          src={`data:${att.mediaType};base64,${att.data}`}
                          alt={displayLabel}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-1 p-1 text-muted">
                          <IconImage size={18} />
                          <span className="max-w-full truncate text-[10px]">{att.name}</span>
                        </div>
                      )}
                      <span className="absolute bottom-1 right-1 rounded-full bg-black/75 px-1.5 font-mono text-[10px] leading-[15px] text-white">
                        {att.index}
                      </span>
                    </div>
                  ) : att.kind === "video" ? (
                    <div
                      title={att.name}
                      className="relative flex h-16 w-16 items-center justify-center overflow-hidden rounded-[12px] border border-line bg-zinc-900 text-white"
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
                      className="flex h-10 max-w-[230px] items-center gap-2 rounded-[10px] border border-line bg-surface px-2.5"
                    >
                      <IconFile size={15} className="shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium leading-tight text-ink">
                          {att.name}
                        </div>
                        {sizeText && (
                          <div className="font-mono text-[10.5px] leading-tight text-muted">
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
                  <div className="absolute -right-1.5 -top-1.5 z-10 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label={`提及${displayLabel}`}
                      title="在光标处 @ 提及（可多次添加）"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => insertMentionAtCaret(att)}
                      className="flex h-5 w-5 items-center justify-center rounded-full border border-line-strong bg-surface-elevated text-ink shadow-sm transition-colors hover:border-blue hover:bg-blue hover:text-white"
                    >
                      <IconAt size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label="移除附件"
                      title="移除"
                      onMouseDown={(e) => e.preventDefault()}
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

        {/* Rich ContentEditable Editor + Chip Hover Tooltip */}
        <div ref={editorWrapRef} className="relative">
          {hoveredChip && (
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
              <button
                type="button"
                aria-label="复制路径"
                title="复制"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void copyHoveredChip()}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {copiedChip ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
              </button>
            </div>
          )}

          <div
            ref={editorRef}
            contentEditable
            role="textbox"
            aria-multiline="true"
            aria-label="消息输入框"
            data-placeholder={placeholderText}
            spellCheck={false}
            onInput={() => {
              resetHistory();
              syncDomToStore();
              refreshTrigger();
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={() => {
              ime.onCompositionEnd();
              resetHistory();
              syncDomToStore();
              refreshTrigger();
            }}
            onKeyDown={onKeyDown}
            onKeyUp={refreshTrigger}
            onMouseUp={refreshTrigger}
            onFocus={saveCaretPosition}
            onPaste={onPaste}
            onMouseOver={handleEditorMouseOver}
            onMouseOut={handleEditorMouseOut}
            className="max-h-[200px] min-h-[26px] w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-[15px] leading-[1.6] text-ink outline-none"
          />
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
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          {/* Left Controls */}
          <div className="-ml-1.5 flex min-w-0 items-center gap-0.5">
            {/* Single circular + button */}
            <div ref={plusRootRef} className="relative shrink-0">
              <button
                type="button"
                title="添加"
                aria-label="添加"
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
                      <button
                        type="button"
                        onClick={() => void handlePickFiles()}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconPaperclip size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-ink">文件</div>
                          <div className="text-[11.5px] text-muted">上传文件或图片</div>
                        </div>
                      </button>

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
                          <div className="text-[13px] font-medium text-ink">Skills</div>
                          <div className="text-[11.5px] text-muted">选择技能</div>
                        </div>
                        <span className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted">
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
                          <div className="text-[13px] font-medium text-ink">插件</div>
                          <div className="text-[11.5px] text-muted">已安装插件与命令</div>
                        </div>
                        <span className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted">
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
                          <div className="text-[13px] font-medium text-ink">计划</div>
                          <div className="text-[11.5px] text-muted">启用计划模式</div>
                        </div>
                        {modeValue === "plan" && (
                          <IconCheckCircle size={15} className="shrink-0 text-blue" />
                        )}
                      </button>
                      </>}

                      <button
                        type="button"
                        onClick={() => {
                          openSideChat(tab.id);
                          setPlusOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                      >
                        <IconSideChat size={16} className="shrink-0 text-muted" />
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-ink">侧边聊天</div>
                          <div className="text-[11.5px] text-muted">/btw 不污染主上下文</div>
                        </div>
                      </button>
                    </div>
                  )}

                  {plusView === "skills" && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => setPlusView("root")}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink"
                          aria-label="返回"
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-[13px] font-medium text-ink">Skills</span>
                      </div>
                      <div className="flex items-center gap-2 rounded-lg border border-line bg-canvas/80 px-2.5 py-1.5">
                        <IconSearch size={13} className="shrink-0 text-muted" />
                        <input
                          type="text"
                          value={skillQuery}
                          onChange={(e) => setSkillQuery(e.target.value)}
                          placeholder="搜索技能..."
                          autoFocus
                          className="w-full bg-transparent text-[12.5px] text-ink outline-none placeholder:text-subtle"
                        />
                      </div>
                      <div className="max-h-[250px] overflow-y-auto">
                        {filteredSkills.length === 0 ? (
                          <div className="px-2.5 py-4 text-center text-[12px] text-muted">
                            暂无匹配的技能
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
                                <span className="truncate font-mono text-[12.5px] font-medium text-ink">
                                  /{skill.slug}
                                </span>
                                <span className="shrink-0 rounded bg-surface px-1.5 py-0.2 text-[10.5px] text-muted">
                                  {SCOPE_LABELS[skill.scope] ?? skill.scope}
                                </span>
                              </div>
                              {skill.name && skill.name !== skill.slug && (
                                <div className="truncate text-[11.5px] text-ink/80">{skill.name}</div>
                              )}
                              {skill.description && (
                                <div className="line-clamp-2 text-[11.5px] leading-snug text-muted">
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
                          aria-label="返回"
                        >
                          <IconChevronRight size={14} className="rotate-180" />
                        </button>
                        <span className="text-[13px] font-medium text-ink">插件与命令</span>
                      </div>
                      <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-0.5">
                        {plugins.length === 0 ? (
                          <div className="px-2.5 py-4 text-center text-[12px] text-muted">
                            暂未安装插件
                          </div>
                        ) : (
                          plugins.map((plugin) => (
                            <div
                              key={plugin.id}
                              className="rounded-lg border border-line bg-surface/60 p-2.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[12.5px] font-medium text-ink">
                                  {plugin.name}
                                </span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <span className="rounded bg-surface-elevated px-1.5 py-0.2 font-mono text-[10px] text-muted">
                                    v{plugin.version}
                                  </span>
                                  <span className="rounded bg-surface-elevated px-1.5 py-0.2 text-[10px] text-muted">
                                    {SCOPE_LABELS[plugin.scope] ?? plugin.scope}
                                  </span>
                                </div>
                              </div>
                              {plugin.description && (
                                <div className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-muted">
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
                                      className="rounded-md border border-line bg-surface-elevated px-1.5 py-0.5 font-mono text-[11px] text-ink transition-colors hover:bg-hover"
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
                                      className="rounded-md border border-line bg-surface-elevated px-1.5 py-0.5 font-mono text-[11px] text-blue transition-colors hover:bg-blue-soft"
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
                icon={acpTab ? <IconHarnessAntigravity size={14} /> : <IconHarnessClaude size={14} />}
                label={harnessLabel(tab.harness)}
                value={tab.harness}
                options={HARNESSES.map((h) => ({ value: h.id, label: h.label, icon: h.id === "claude" ? <IconHarnessClaude size={14} /> : <IconHarnessAntigravity size={14} />,
                  ...(h.id === "antigravity" && harnessStatuses.antigravity?.installed === false ? { disabled: true, description: "未安装" } : {}) }))}
                onChange={(value) => setHarness(value as HarnessId)}
              />
            ) : (
              <span title={`会话已绑定 ${harnessLabel(tab.harness)}，新建会话可切换`} className={`${PILL_TRIGGER_CLASS} text-muted`}>
                {acpTab ? <IconHarnessAntigravity size={14} /> : <IconHarnessClaude size={14} />}
                {harnessLabel(tab.harness)}
              </span>
            )}
            {acpTab ? (modeOption ? (
              <AcpOptionPill option={modeOption} value={tab.live ? modeOption.currentValue : tab.acpConfig[modeOption.id] ?? modeOption.currentValue} onChange={(value) => void setAcpConfig(modeOption.id, value)} />
            ) : selectOptions.length === 0 ? <span className="text-[12px] text-subtle">首次发送后可选择模型与模式</span> : null) : (
            <PillMenu
              icon={<PermissionModeIcon mode={modeValue} size={14} />}
              label={modeLabel}
              value={modeValue}
              options={MODE_OPTIONS}
              warn={modeValue === "bypass"}
              triggerClassName={`${PILL_TRIGGER_CLASS} min-w-0 max-w-[120px] whitespace-nowrap transition-colors hover:bg-hover ${permissionModeTone(modeValue)}`}
              onChange={(value) => void setMode(value as UiMode)}
            />
            )}
          </div>

          {/* Right Controls */}
          <div className="ml-auto flex min-w-0 max-w-full items-center gap-0.5">
            {/* Context Window & Usage Quota Popover */}
            <ContextUsageTrigger
              tab={tab}
              open={usageOpen}
              canCompact={!acpTab && !running && !blocked && canLaunch}
              onToggle={() => {
                setUsageOpen((prev) => !prev);
                setPlusOpen(false);
                setModelOpen(false);
              }}
              onClose={() => setUsageOpen(false)}
              onCompact={() => {
                setUsageOpen(false);
                setDraftSegments([{ type: "text", text: "/compact" }]);
                void send();
              }}
            />

            {/* Unified Model · Effort Trigger */}
            {acpTab ? otherOptions.map((option) => (
              <AcpOptionPill key={option.id} option={option} value={tab.live ? option.currentValue : tab.acpConfig[option.id] ?? option.currentValue} onChange={(value) => void setAcpConfig(option.id, value)} />
            )) : <div ref={modelRootRef} className="relative min-w-0">
              <button
                type="button"
                title={unifiedModelLabel}
                onClick={() => {
                  setModelOpen((prev) => !prev);
                  setPlusOpen(false);
                  setUsageOpen(false);
                }}
                className={`${PILL_TRIGGER_CLASS} min-w-0 max-w-[140px] text-muted transition-colors hover:bg-hover hover:text-ink`}
              >
                <span className="truncate">{unifiedModelLabel}</span>
                <IconChevronDown size={13} className="shrink-0 opacity-70" />
              </button>

              {modelOpen && (
                <div className="popover-panel absolute bottom-full right-0 z-30 mb-2 w-[260px] p-2">
                  <div className="px-2 pb-1 text-[11px] font-medium text-muted">模型</div>
                  <div className="flex flex-col gap-0.5">
                    {models.map((item) => {
                      const active = item.value === model?.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          onClick={() => {
                            void setModel(item.value);
                            setModelOpen(false);
                          }}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover ${
                            active ? "bg-hover/70" : ""
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-medium text-ink">
                              {item.displayName}
                            </div>
                            {item.description && (
                              <div className="truncate text-[11px] text-muted">
                                {item.description}
                              </div>
                            )}
                          </div>
                          {active && <IconCheck size={14} className="shrink-0 text-ink" />}
                        </button>
                      );
                    })}
                  </div>

                  {effortLevels.length > 0 && (
                    <>
                      <div className="my-2 border-t border-line" />
                      <div className="px-2 pb-1.5 text-[11px] font-medium text-muted">
                        思考强度
                      </div>
                      <div className="flex flex-wrap gap-1.5 px-1 pb-0.5">
                        {[
                          { value: "", label: "默认" },
                          ...effortLevels.map((level) => ({
                            value: level,
                            label: EFFORT_LABELS[level] ?? level,
                          })),
                        ].map((chip) => {
                          const active = (tab.effort ?? "") === chip.value;
                          return (
                            <button
                              key={chip.value || "default"}
                              type="button"
                              onClick={() => {
                                void setEffort(chip.value || null);
                                setModelOpen(false);
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-[12px] transition-colors ${
                                active
                                  ? "border-accent bg-accent font-medium text-accent-ink"
                                  : "border-line bg-surface text-muted hover:bg-hover hover:text-ink"
                              }`}
                            >
                              {chip.label}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>}

            {/* Circular Send / Queue + Stop Controls */}
            <div className="ml-1.5 flex items-center gap-1.5">
              <button
                type="button"
                disabled={submitMode === "disabled" || submitMode === "images_unsupported"}
                onClick={handleSubmit}
                aria-label={running && !isBtwDraft ? "加入排队" : "发送"}
                title={
                  submitMode === "images_unsupported"
                    ? imagesUnsupported ? "此运行环境不支持图片" : "回复生成中暂不支持图片排队"
                    : running && !isBtwDraft
                      ? "加入排队 (Enter)"
                      : "发送 (Enter)"
                }
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink transition-opacity hover:opacity-90"
              >
                <IconSend size={15} />
              </button>
              {running && (
                <button
                  type="button"
                  onClick={() => void stop()}
                  aria-label="停止"
                  title="停止"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-colors hover:bg-active"
                >
                  <IconStop size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
