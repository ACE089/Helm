import {
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useAnchorScroll } from "./use-anchor-scroll";
import { isImeComposing } from "./ime";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import { resolveSessionKey, useReviewStore } from "../review/store";
import {
  extractSessionFilePaths,
  parseFileReference,
  resolveWorkspaceFileCandidates,
  splitPlainTextFileRefs,
  type FileCandidate,
  type ParsedFileRef,
} from "./file-path-resolver";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconCheck, IconChevronRight, IconCopy } from "./Icons";
import { parseMarkdownDetails, type MarkdownSegment } from "./details-markdown";
import {
  hastTableToMarkdown,
  tableElementToMarkdown,
  type HastNodeLike,
} from "./table-markdown";

import { writeClipboardText } from "./clipboard";
export { writeClipboardText };

function IconMoreVertical({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <circle cx="12" cy="5.5" r="1.5" fill="currentColor" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
      <circle cx="12" cy="18.5" r="1.5" fill="currentColor" />
    </svg>
  );
}

function IconMoveHorizontal({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="m18 8 4 4-4 4" />
      <path d="M2 12h20" />
      <path d="m6 8-4 4 4 4" />
    </svg>
  );
}

function IconShrinkHorizontal({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="M2 12h7" />
      <path d="m6 8 4 4-4 4" />
      <path d="M22 12h-7" />
      <path d="m18 8-4 4 4 4" />
    </svg>
  );
}

const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

export interface MarkdownNavigationContextValue {
  tabId?: string;
  cwd?: string;
  sessionId?: string;
}

const MarkdownNavigationContext = createContext<MarkdownNavigationContextValue | null>(null);

export function MarkdownNavigationProvider({
  value,
  children,
}: {
  value: MarkdownNavigationContextValue;
  children: ReactNode;
}) {
  return (
    <MarkdownNavigationContext.Provider value={value}>
      {children}
    </MarkdownNavigationContext.Provider>
  );
}

interface MdastNodeLike {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNodeLike[];
}

const SKIP_AUTOLINK_PARENTS = new Set([
  "link",
  "linkReference",
  "code",
  "inlineCode",
  "html",
  "definition",
  "image",
  "imageReference",
]);

function remarkFilePaths() {
  return (tree: MdastNodeLike) => {
    const walk = (node: MdastNodeLike) => {
      if (!Array.isArray(node.children) || SKIP_AUTOLINK_PARENTS.has(node.type)) return;

      let changed = false;
      const nextChildren: MdastNodeLike[] = [];

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const parts = splitPlainTextFileRefs(child.value);
          if (parts.length > 1 || (parts.length === 1 && parts[0].kind === "file")) {
            changed = true;
            for (const part of parts) {
              if (part.kind === "text") {
                if (part.text) nextChildren.push({ type: "text", value: part.text });
              } else {
                nextChildren.push({
                  type: "link",
                  url: `helm-file://${encodeURIComponent(part.text)}`,
                  children: [{ type: "text", value: part.text }],
                });
              }
            }
            continue;
          }
        }
        walk(child);
        nextChildren.push(child);
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    walk(tree);
  };
}

function markdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^(?:helm-file|file):\/\//i.test(trimmed)) {
    return trimmed;
  }
  return defaultUrlTransform(url);
}

export function hasNonCollapsedSelection(): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

export function CodeBlock(props: ComponentPropsWithoutRef<"pre">) {
  useUiLanguage();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = extractText(props.children);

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
      timerRef.current = setTimeout(() => setCopied(false), 1200);
    } else {
      useApp.getState().showToast(msg("复制失败"), "error");
    }
  };

  return (
    <InsidePreContext.Provider value={true}>
      <div className="group/code relative my-3 min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-code-block">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={`absolute right-2 top-2 z-10 rounded-md bg-code-block/90 px-2 py-0.5 text-ui-xs backdrop-blur-[2px] transition-opacity hover:bg-hover hover:text-ink focus-visible:opacity-100 ${
            copied
              ? "text-ok opacity-100"
              : "text-muted opacity-0 group-hover/code:opacity-100"
          }`}
        >
          {copied ? msg("已复制") : msg("复制")}
        </button>
        <pre className="!my-0 overflow-x-auto p-3 font-mono text-code leading-[1.6]" {...props} />
      </div>
    </InsidePreContext.Provider>
  );
}

const EXPANDED_MAX_WIDTH_PX = 1280;
const EXPANDED_SIDE_GUTTER_PX = 24;
const TABLE_MENU_WIDTH_PX = 176;
const TABLE_MENU_ESTIMATED_HEIGHT_PX = 88;

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let curr = el?.parentElement ?? null;
  while (curr) {
    const style = window.getComputedStyle(curr);
    if (style.overflowY === "auto" || style.overflowY === "scroll") {
      return curr;
    }
    curr = curr.parentElement;
  }
  return null;
}

interface ExpandedLayout {
  width: number;
  marginLeft: number;
}

type TableBlockProps = ComponentPropsWithoutRef<"table"> & {
  node?: HastNodeLike;
};

export function TableBlock({ node, children, ...tableProps }: TableBlockProps) {
  useUiLanguage();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [expandedLayout, setExpandedLayout] = useState<ExpandedLayout | null>(null);
  const [menuAlign, setMenuAlign] = useState<"right" | "left">("right");
  const [menuPlacement, setMenuPlacement] = useState<"bottom" | "top">("bottom");

  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (!expanded) {
      setExpandedLayout(null);
      return;
    }

    const wrap = wrapRef.current;
    const parent = wrap?.parentElement;
    if (!wrap || !parent) return;

    const scrollContainer = findScrollContainer(wrap);

    const updateLayout = () => {
      const parentRect = parent.getBoundingClientRect();
      const parentWidth = parentRect.width;
      if (parentWidth <= 0) return;

      if (!scrollContainer) {
        setExpandedLayout({ width: parentWidth, marginLeft: 0 });
        return;
      }

      const containerRect = scrollContainer.getBoundingClientRect();
      const spaceLeft = Math.max(0, parentRect.left - containerRect.left - EXPANDED_SIDE_GUTTER_PX);
      const spaceRight = Math.max(
        0,
        containerRect.right - parentRect.right - EXPANDED_SIDE_GUTTER_PX,
      );
      const maxAvailable = Math.min(parentWidth + spaceLeft + spaceRight, EXPANDED_MAX_WIDTH_PX);
      const targetWidth = Math.max(parentWidth, Math.floor(maxAvailable));
      const extra = Math.max(0, targetWidth - parentWidth);
      if (extra <= 4) {
        setExpandedLayout(null);
        return;
      }
      const shiftLeft = Math.min(spaceLeft, Math.max(extra / 2, extra - spaceRight));

      setExpandedLayout({
        width: targetWidth,
        marginLeft: Math.round(shiftLeft),
      });
    };

    updateLayout();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateLayout);
      observer.observe(parent);
      if (scrollContainer && scrollContainer !== parent) {
        observer.observe(scrollContainer);
      }
    }
    window.addEventListener("resize", updateLayout);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateLayout);
    };
  }, [expanded]);

  const handleToggleMenu = () => {
    if (!open && wrapRef.current && triggerRef.current) {
      const wrapRect = wrapRef.current.getBoundingClientRect();
      const triggerRect = triggerRef.current.getBoundingClientRect();
      const scrollContainer = findScrollContainer(wrapRef.current);
      const containerRect = scrollContainer?.getBoundingClientRect();
      const leftBound = containerRect ? containerRect.left + 8 : 8;
      setMenuAlign(wrapRect.right - TABLE_MENU_WIDTH_PX < leftBound ? "left" : "right");
      const bottomBound = containerRect
        ? Math.min(window.innerHeight - 8, containerRect.bottom)
        : window.innerHeight - 8;
      const spaceBelow = bottomBound - triggerRect.bottom;
      const topBound = containerRect ? Math.max(8, containerRect.top) : 8;
      const spaceAbove = triggerRect.top - topBound;
      setMenuPlacement(
        spaceBelow < TABLE_MENU_ESTIMATED_HEIGHT_PX && spaceAbove > spaceBelow ? "top" : "bottom",
      );
    }
    setOpen((prev) => !prev);
  };

  const handleCopyMarkdown = async () => {
    setOpen(false);
    const markdown = hastTableToMarkdown(node) || tableElementToMarkdown(tableRef.current);
    const { showToast } = useApp.getState();
    if (!markdown) {
      showToast(msg("表格内容为空，无法复制"), "error");
      return;
    }

    const ok = await writeClipboardText(markdown);
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
      showToast(msg("已复制为 Markdown"), "info");
    } else {
      showToast(msg("复制失败"), "error");
    }
  };

  const handleToggleWidth = () => {
    setExpanded((prev) => !prev);
    setOpen(false);
  };

  const wrapStyle: CSSProperties | undefined =
    expanded && expandedLayout
      ? {
          width: `${expandedLayout.width}px`,
          maxWidth: "none",
          marginLeft: expandedLayout.marginLeft > 0 ? `-${expandedLayout.marginLeft}px` : undefined,
        }
      : undefined;

  return (
    <div
      ref={wrapRef}
      data-expanded={expanded ? "true" : undefined}
      style={wrapStyle}
      className={`md-table-wrap group/table relative my-3 ${
        expanded ? "w-full" : "w-fit max-w-full"
      }`}
    >
      <div className="md-table-frame overflow-hidden rounded-[10px] border border-line bg-canvas">
        <div className="md-table-scroll overflow-x-auto">
          <table ref={tableRef} {...tableProps}>
            {children}
          </table>
        </div>
      </div>

      <div
        ref={menuRef}
        className={`absolute right-1.5 top-[5px] z-20 transition-opacity ${
          open || copied
            ? "opacity-100"
            : "opacity-0 group-hover/table:opacity-100 group-focus-within/table:opacity-100"
        }`}
      >
        <button
          ref={triggerRef}
          type="button"
          aria-label={msg("表格操作")}
          aria-haspopup="menu"
          aria-expanded={open}
          title={copied ? msg("已复制") : msg("表格操作")}
          onClick={handleToggleMenu}
          className={`flex h-[26px] w-[26px] items-center justify-center rounded-full backdrop-blur-[2px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong ${
            open
              ? "bg-active text-ink"
              : copied
                ? "bg-surface/90 text-ok"
                : "bg-surface/85 text-muted hover:bg-hover hover:text-ink"
          }`}
        >
          {copied ? <IconCheck size={14} className="text-ok" /> : <IconMoreVertical size={14} />}
        </button>

        {open && (
          <div
            role="menu"
            aria-label={msg("表格操作")}
            className={`popover-panel absolute z-30 min-w-[172px] p-1 ${
              menuPlacement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"
            } ${menuAlign === "right" ? "right-0" : "left-0"}`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopyMarkdown()}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ui font-medium text-ink transition-colors hover:bg-hover"
            >
              <IconCopy size={14} className="text-muted" />
              <span>{msg("复制为 Markdown")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={handleToggleWidth}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ui font-medium text-ink transition-colors hover:bg-hover"
            >
              {expanded ? (
                <IconShrinkHorizontal size={14} className="text-muted" />
              ) : (
                <IconMoveHorizontal size={14} className="text-muted" />
              )}
              <span>{expanded ? msg("恢复宽度") : msg("展开宽度")}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function extractText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractText((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

export function openLink(href: string) {
  bridge.openExternal(href).catch((error: { code?: string; message?: string }) => {
    const { notify } = useApp.getState();
    if (error.code === "guard_required") {
      void writeClipboardText(href);
      notify(msg("已复制链接，请在 ClaudeGuard 的隔离浏览器中打开"), "info");
    } else {
      notify(msg("无法打开链接：{message}", { message: error.message ?? "" }), "error");
    }
  });
}

const FILE_PICKER_OPEN_EVENT = "helm:file-candidate-picker-open";
const FILE_PICKER_ESTIMATED_WIDTH = 360;
const FILE_PICKER_ESTIMATED_HEIGHT = 240;

interface CandidatePickerState {
  anchor: HTMLElement;
  anchorRect: DOMRect;
  fileName: string;
  line?: number;
  endLine?: number;
  tabId: string;
  candidates: FileCandidate[];
}

function formatLineSuffix(line?: number, endLine?: number): string {
  if (!line) return "";
  return endLine ? `:${line}-${endLine}` : `:${line}`;
}

function FileCandidatePopover({
  picker,
  onSelect,
  onClose,
}: {
  picker: CandidatePickerState;
  onSelect: (candidate: FileCandidate) => void;
  onClose: () => void;
}) {
  useUiLanguage();
  const [activeIndex, setActiveIndex] = useState(0);
  const popoverRef = useRef<HTMLDivElement>(null);
  useAnchorScroll(picker.anchor, onClose);
  useLayoutEffect(() => {
    popoverRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number }>(() => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const left = Math.min(Math.max(12, picker.anchorRect.left), Math.max(12, vw - FILE_PICKER_ESTIMATED_WIDTH - 12));
    const spaceBelow = vh - picker.anchorRect.bottom;
    if (spaceBelow >= FILE_PICKER_ESTIMATED_HEIGHT + 16 || spaceBelow >= picker.anchorRect.top) {
      return { left, top: picker.anchorRect.bottom + 6 };
    }
    return { left, bottom: vh - picker.anchorRect.top + 6 };
  });

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.min(Math.max(12, picker.anchorRect.left), Math.max(12, vw - rect.width - 12));
    const spaceBelow = vh - picker.anchorRect.bottom;
    if (spaceBelow >= rect.height + 12 || spaceBelow >= picker.anchorRect.top) {
      setCoords({ left, top: picker.anchorRect.bottom + 6 });
    } else {
      setCoords({ left, bottom: vh - picker.anchorRect.top + 6 });
    }
  }, [picker.anchorRect, picker.candidates.length]);

  useEffect(() => {
    setActiveIndex(0);
  }, [picker]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!popoverRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % picker.candidates.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((prev) => (prev - 1 + picker.candidates.length) % picker.candidates.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (event.repeat) return;
        const chosen = picker.candidates[activeIndex];
        if (chosen) onSelect(chosen);
      }
    };
    const onResize = () => onClose();

    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [activeIndex, onClose, onSelect, picker.candidates]);

  const lineLabel = formatLineSuffix(picker.line, picker.endLine);

  return createPortal(
    <div
      ref={popoverRef}
      role="listbox"
      aria-label={msg("选择要打开的 {name}", { name: picker.fileName })}
      data-file-candidate-picker="true"
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        top: coords.top !== undefined ? `${coords.top}px` : undefined,
        bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
        zIndex: 60,
      }}
      className="popover-panel w-[min(380px,calc(100vw-24px))] overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileTypeBadge fileName={picker.fileName} />
          <span className="truncate text-ui-sm font-medium text-ink">
            {picker.fileName}
            {lineLabel}
          </span>
        </div>
        <span className="shrink-0 text-ui-xs text-subtle">
          {msg("{count} 个同名文件", { count: picker.candidates.length })}
        </span>
      </div>

      <div className="max-h-[260px] overflow-y-auto p-1">
        {picker.candidates.map((cand, idx) => (
          <button
            key={cand.relPath}
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            onMouseMove={() => setActiveIndex(idx)}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onSelect(cand);
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
              idx === activeIndex ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover"
            }`}
          >
            <FileTypeBadge fileName={cand.fileName} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className="truncate font-mono text-ui-sm font-medium text-ink"
                  title={cand.relPath}
                >
                  {cand.dirPath || msg("根目录")}
                </span>
                {cand.inSession && (
                  <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px text-ui-xs font-medium text-blue">
                    {msg("当前会话")}
                  </span>
                )}
              </div>
              <div className="truncate font-mono text-code-sm text-subtle">
                {cand.relPath}
              </div>
            </div>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function useFileReferenceOpener() {
  const pickerInstanceId = useId();
  const navCtx = useContext(MarkdownNavigationContext);
  const [picker, setPicker] = useState<CandidatePickerState | null>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!picker) return;
    const onOtherOpen = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail !== pickerInstanceId) {
        setPicker(null);
      }
    };
    window.addEventListener(FILE_PICKER_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(FILE_PICKER_OPEN_EVENT, onOtherOpen);
  }, [picker, pickerInstanceId]);

  const closePicker = useCallback(() => {
    setPicker(null);
    triggerElRef.current?.focus({ preventScroll: true });
  }, []);

  const handleSelectCandidate = useCallback(
    (candidate: FileCandidate) => {
      if (!picker) return;
      const targetTabId = picker.tabId;
      const targetLine = picker.line;
      const targetEndLine = picker.endLine;
      setPicker(null);
      void useApp.getState().openFileInWorkbench(candidate.relPath, {
        tabId: targetTabId,
        line: targetLine,
        endLine: targetEndLine,
        knownRelative: true,
      });
    },
    [navCtx, picker],
  );

  const openFileRef = useCallback(
    async (fileRef: ParsedFileRef, anchorEl: HTMLElement | null) => {
      triggerElRef.current = anchorEl;
      const appState = useApp.getState();
      const targetTabId = navCtx?.tabId ?? appState.activeTabId ?? undefined;
      const tab = targetTabId ? appState.tabs[targetTabId] : undefined;
      const effectiveCwd = tab?.cwd ?? navCtx?.cwd;
      const effectiveSessionId = tab?.chat.sessionId ?? navCtx?.sessionId;

      if (!effectiveCwd) {
        await appState.openFileInWorkbench(fileRef.rawPath, {
          tabId: targetTabId,
          cwd: effectiveCwd,
          sessionId: effectiveSessionId,
          line: fileRef.line,
          endLine: fileRef.endLine,
        });
        return;
      }

      const sessionKey = tab ? resolveSessionKey(tab) : (effectiveSessionId ?? targetTabId);
      const turnPaths = sessionKey
        ? useReviewStore
            .getState()
            .getSessionTurns(sessionKey)
            .flatMap((turn) => turn.files.map((f) => f.workspaceRelPath))
        : [];
      const sessionPaths = tab ? extractSessionFilePaths(tab.chat.items, effectiveCwd, turnPaths) : turnPaths;

      const resolved = await resolveWorkspaceFileCandidates(bridge, effectiveCwd, fileRef.rawPath, {
        overrideLine: fileRef.line,
        overrideEndLine: fileRef.endLine,
        sessionPaths,
      });

      if (resolved.candidates.length === 1) {
        const only = resolved.candidates[0];
        await useApp.getState().openFileInWorkbench(only.relPath, {
          tabId: targetTabId,
          cwd: effectiveCwd,
          sessionId: effectiveSessionId,
          line: resolved.line,
          endLine: resolved.endLine,
          knownRelative: true,
          preloaded: only.preloaded,
        });
        return;
      }

      if (resolved.candidates.length === 0 && resolved.blockedReason) {
        useApp.getState().showToast(resolved.blockedReason, "warn");
        return;
      }

      if (resolved.candidates.length > 1 && anchorEl && targetTabId) {
        window.dispatchEvent(
          new CustomEvent<string>(FILE_PICKER_OPEN_EVENT, { detail: pickerInstanceId }),
        );
        const fileName =
          fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
        setPicker({
          anchor: anchorEl,
          anchorRect: anchorEl.getBoundingClientRect(),
          fileName,
          line: resolved.line,
          endLine: resolved.endLine,
          tabId: targetTabId,
          candidates: resolved.candidates,
        });
        return;
      }

      await useApp.getState().openFileInWorkbench(fileRef.rawPath, {
        tabId: targetTabId,
        cwd: effectiveCwd,
        sessionId: effectiveSessionId,
        line: fileRef.line,
        endLine: fileRef.endLine,
      });
    },
    [navCtx, pickerInstanceId],
  );

  const pickerNode = useMemo(
    () =>
      picker ? (
        <FileCandidatePopover
          picker={picker}
          onSelect={handleSelectCandidate}
          onClose={closePicker}
        />
      ) : null,
    [closePicker, handleSelectCandidate, picker],
  );

  return { openFileRef, pickerNode };
}

function renderFileLinkChildren(badgeFileName: string, children: ReactNode): ReactNode {
  if (Array.isArray(children) && children.length === 1) children = children[0] as ReactNode;
  if (
    isValidElement<{ children?: ReactNode }>(children) &&
    (children.type === MarkdownCode || children.type === "code") &&
    typeof children.props.children === "string"
  ) {
    return cloneElement(children, {}, renderFileLinkChildren(badgeFileName, children.props.children));
  }
  if (typeof children === "string" && children.length > 0) {
    // Glue the icon to a short leading prefix (up to first `/` or 14 chars, or whole short filename <= 28 chars)
    // so the icon is never orphaned alone at the end of a wrapped line while long paths still wrap cleanly.
    let splitAt = children.length;
    if (children.length > 28) {
      const firstSlash = children.indexOf("/");
      if (firstSlash >= 0 && firstSlash < 18) {
        splitAt = firstSlash + 1;
      } else {
        splitAt = 12;
      }
    }
    const head = children.slice(0, splitAt);
    const tail = children.slice(splitAt);
    return (
      <>
        <span className="inline-block whitespace-nowrap align-baseline">
          <FileTypeBadge fileName={badgeFileName} inline />
          {head}
        </span>
        {tail}
      </>
    );
  }

  return (
    <>
      <FileTypeBadge fileName={badgeFileName} inline />
      {children}
    </>
  );
}

function MarkdownLink({ href, children }: ComponentPropsWithoutRef<"a">) {
  useUiLanguage();
  const { openFileRef, pickerNode } = useFileReferenceOpener();
  const fileRef = href
    ? parseFileReference(href, { allowBareFilename: true, fromLinkHref: true })
    : null;

  if (fileRef) {
    const lineLabel = formatLineSuffix(fileRef.line, fileRef.endLine);
    const badgeFileName =
      fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
    return (
      <>
        <a
          href={href}
          title={msg("在右侧查看 {path}{line}", { path: fileRef.rawPath, line: lineLabel })}
          className="chat-file-link"
          onClick={(event) => {
            event.preventDefault();
            if (hasNonCollapsedSelection()) return;
            void openFileRef(fileRef, event.currentTarget);
          }}
        >
          <InsideLinkContext.Provider value={true}>
            {renderFileLinkChildren(badgeFileName, children)}
          </InsideLinkContext.Provider>
        </a>
        {pickerNode}
      </>
    );
  }

  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (hasNonCollapsedSelection()) return;
        if (href) openLink(href);
      }}
    >
      <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
    </a>
  );
}

function MarkdownCode({ className, children, ...props }: ComponentPropsWithoutRef<"code">) {
  useUiLanguage();
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);
  const { openFileRef, pickerNode } = useFileReferenceOpener();

  if (insidePre || insideLink) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }

  const text = extractText(children).trim();
  const fileRef = text ? parseFileReference(text, { allowBareFilename: true }) : null;
  if (fileRef) {
    const lineLabel = formatLineSuffix(fileRef.line, fileRef.endLine);
    const badgeFileName =
      fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
    return (
      <>
        <code
          role="button"
          tabIndex={0}
          title={msg("点击在右侧查看 {path}{line}", { path: fileRef.rawPath, line: lineLabel })}
          onClick={(event) => {
            event.preventDefault();
            if (hasNonCollapsedSelection()) return;
            event.stopPropagation();
            void openFileRef(fileRef, event.currentTarget);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void openFileRef(fileRef, event.currentTarget);
            }
          }}
          className="chat-file-link"
          {...props}
        >
          {renderFileLinkChildren(badgeFileName, children)}
        </code>
        {pickerNode}
      </>
    );
  }

  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  pre: CodeBlock,
  code: MarkdownCode,
  table: TableBlock,
  a: MarkdownLink,
};

const TEXT_ONLY_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  img: ({ alt }) => alt || null,
};

const SUMMARY_REMARK_PLUGINS = [remarkGfm];
const SUMMARY_INLINE_ELEMENTS = ["p", "a", "code", "em", "strong", "del", "img", "br"];
const SUMMARY_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  a: MarkdownLink,
  img: ({ alt }) => alt || null,
};

const REMARK_PLUGINS = [remarkGfm, remarkFilePaths];
const REHYPE_PLUGINS = [rehypeHighlight];

export function MarkdownDetailsBlock({
  summary,
  defaultOpen = false,
  children,
}: {
  summary: string | null;
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  useUiLanguage();
  const [open, setOpen] = useState(defaultOpen);
  const label = summary ?? msg("详情");
  const needsInlineMarkdown = summary !== null && /[*_`~[\]\\<&]/.test(summary);
  const hasBody = children !== null && children !== undefined && children !== false;

  return (
    <details
      className="md-details"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) setOpen(next);
      }}
    >
      <summary
        className="md-details-summary"
        onClick={(event) => {
          if (hasNonCollapsedSelection()) {
            event.preventDefault();
            return;
          }
          const target = event.target as HTMLElement | null;
          if (target?.closest("a, button, [role='button']")) {
            event.preventDefault();
          }
        }}
      >
        <IconChevronRight
          size={13}
          className={`md-details-chevron shrink-0 transition-transform duration-150 ${
            open ? "rotate-90" : ""
          }`}
        />
        <span className="md-details-title min-w-0">
          {needsInlineMarkdown ? (
            <ReactMarkdown
              remarkPlugins={SUMMARY_REMARK_PLUGINS}
              urlTransform={markdownUrlTransform}
              components={SUMMARY_COMPONENTS}
              allowedElements={SUMMARY_INLINE_ELEMENTS}
              unwrapDisallowed
            >
              {label}
            </ReactMarkdown>
          ) : (
            label
          )}
        </span>
      </summary>
      {hasBody && <div className="md-details-body">{children}</div>}
    </details>
  );
}

function renderMarkdownSegments(
  segments: readonly MarkdownSegment[],
  components: Components,
): ReactNode {
  return segments.map((segment, index) => {
    if (segment.kind === "markdown") {
      return (
        <ReactMarkdown
          key={`md-${index}`}
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          urlTransform={markdownUrlTransform}
          components={components}
        >
          {segment.text}
        </ReactMarkdown>
      );
    }
    return (
      <MarkdownDetailsBlock
        key={`details-${index}`}
        summary={segment.summary}
        defaultOpen={segment.defaultOpen}
      >
        {segment.children.length > 0
          ? renderMarkdownSegments(segment.children, components)
          : null}
      </MarkdownDetailsBlock>
    );
  });
}

export const Markdown = memo(function Markdown({
  text,
  hideImages,
  streaming,
}: {
  text: string;
  hideImages?: boolean;
  streaming?: boolean;
}) {
  const components = hideImages ? TEXT_ONLY_COMPONENTS : MARKDOWN_COMPONENTS;
  const segments = useMemo(
    () => parseMarkdownDetails(text, { streaming }),
    [text, streaming],
  );

  return (
    <div className="prose-chat min-w-0 select-text text-ink">
      {renderMarkdownSegments(segments, components)}
    </div>
  );
});
